//+------------------------------------------------------------------+
//| CopyAgent: une una terminal MT5 con el coordinador del copiador.  |
//|                                                                    |
//| Maestra: informa de su estado y nunca abre. Solo si se autoriza,  |
//| cambia el SL o TP de una posición o la cierra desde el panel.     |
//| Seguidora: además ejecuta las órdenes del coordinador, y solo si  |
//| la cuenta es la escrita en los parámetros y se ha activado la     |
//| autorización. Una cuenta real necesita además la suya. Repite sus |
//| comprobaciones cada vez.                                          |
//|                                                                    |
//| Mensajes: docs/protocolo.md. Antes de usarlo: Herramientas >      |
//| Opciones > Asesores Expertos, añadir 127.0.0.1 a WebRequest.      |
//+------------------------------------------------------------------+
#property version "1.00"
#include "Json.mqh"

enum AgentRole
{
   ROLE_SLAVE,  // Seguidora
   ROLE_MASTER  // Maestra
};

input AgentRole InpRole    = ROLE_SLAVE; // Papel de esta cuenta
input long      InpAccount = 0;          // Número de la cuenta
input string    InpKey     = "";         // Clave local (la de config.toml)
input int       InpPort    = 7800;       // Puerto del coordinador
input bool      InpTrade   = false;      // Seguidora: autorizo copiar órdenes en esta cuenta
input bool      InpManage  = false;      // Maestra: autorizo mover y cerrar desde el panel
input bool      InpReal    = false;      // Autorizo usar esta cuenta REAL, con dinero de verdad

const int   PROTOCOL       = 3;
const ulong RETRY_MS       = 1000;
const ulong REFUSED_MS     = 10000;  // tras un rechazo no sirve insistir cada segundo
const ulong SNAPSHOT_MS    = 500;
const ulong SYMBOLS_MS     = 1000;   // cada cuánto se mira si cambiaron
const ulong SYMBOLS_MAX_MS = 60000;  // y cada cuánto se envían aunque no cambien
const ulong DOWN_MS        = 3000;
const ulong SETTLE_MS      = 5000;
const ulong RESULT_MS      = 60000;  // sin resultado en este tiempo, se declara dudosa
const ulong REINIT_MS      = 5000;   // y en este, si el EA se reinició y pudo perderse el resultado
const ulong PRICE_MS       = 5000;   // un precio que no cambia en este tiempo no es fiable
const ulong CANDLES_MS     = 500;
const ulong CANDLES_ALL_MS = 5000;   // cada cuánto se insiste si aún no las hay todas
const ulong CANDLES_SLOW   = 200;    // si pedirlas tarda más, no se piden: el EA no hace nada mientras espera
const int   CANDLES        = 120;    // las que se mandan de una vez; después, las dos últimas
const int   CLOSED_READ    = 5;      // posiciones cerradas que se leen por ciclo: la copia no espera
const ulong CLOSED_US      = 5000;   // y microsegundos que se dedican a leerlas
const ulong CLOSED_RETRY   = 250;    // milisegundos hasta repetir una lectura fallida
const int   CLOSED_SEND    = 50;     // y las que caben en un mensaje
const ulong CLOSED_MS      = 10000;  // lo que se espera a que el historial tenga una posición completa
const int   MAX_BUFFER     = 1048576;
const int   DAY            = 86400;

// Una orden aceptada por la terminal y aún sin resultado final.
struct Request
{
   ulong  magic;
   string number;
   uint   id;        // el que asigna OrderSendAsync
   ulong  order;     // solo si el bróker dijo "colocada"
   ulong  sent_at;
   bool   critical;  // apertura o recorte: repetirla haría daño
   bool   manage;    // del panel a la maestra: su número no es el de una copia
};

// Una posición que falta entera en el historial.
struct Late
{
   ulong position;
   ulong since;      // desde cuándo se espera; cero si ya no
};

// Un símbolo del que se envían velas.
struct Chart
{
   string symbol;
   int    handle;    // indicador que hace que MT5 las descargue sin detener el EA
   ulong  next;      // cuándo toca
   bool   slow;      // pedirlas detuvo el EA: no se piden más
   ulong  all_at;    // última petición completa; cero si hace falta otra
   int    all_bars;  // las que había entonces
   int    count;     // cuántas llevaba el último envío completo
   long   last;      // hora de la última
   string sent;      // último mensaje, para no repetirlo
};

// --- Conexión
int    g_socket = INVALID_HANDLE;
bool   g_ready = false;          // el coordinador respondió "welcome"
uchar  g_buffer[];
ulong  g_next_attempt = 0;
ulong  g_heard = 0;              // última señal en esta conexión, para cerrarla si enmudece
bool   g_confirmed = false;      // ha confirmado alguna foto en esta conexión
ulong  g_last_ack = 0;           // última foto confirmada, en cualquier conexión
bool   g_alive = true;           // para avisar una sola vez de cada caída
string g_problem = "";           // último problema mostrado

// --- Fotos
ulong  g_seq = 0;
ulong  g_last_snapshot = 0;
bool   g_dirty = false;          // algo cambió: hace falta una foto
string g_symbols[];
long   g_price_times[];          // hora del último precio de cada símbolo...
ulong  g_price_seen[];           // ...y cuándo se vio cambiar; cero si aún no ha cambiado
string g_symbols_sent = "";
ulong  g_symbols_checked = 0;
ulong  g_symbols_sent_at = 0;
string g_track_positions[];
string g_track_magics[];
string g_track_since[];

// --- Panel
Chart  g_charts[];
long   g_closed_since = -1;      // petición sin contestar; -1 si no hay
bool   g_closed_listed = false;  // ya se sabe qué posiciones hay que leer
ulong  g_closed_ids[];
int    g_closed_next = 0;
string g_closed_list = "";       // las leídas y aún sin enviar
int    g_closed_count = 0;
ulong  g_closed_left[];          // las que no se pudieron leer: se dejan para el final
ulong  g_closed_retry = 0;       // hasta cuándo se espera para repetir
Late   g_late[];                 // se conserva entre peticiones

// --- Estabilización
bool   g_streak = false;
bool   g_settled = false;
ulong  g_streak_start = 0;
ulong  g_streak_last = 0;
long   g_first_price = 0;

// --- Órdenes
Request g_requests[];
string  g_results[];             // resultados por enviar
string  g_submitted[];           // aperturas y recortes ya enviados al bróker

//--- Eventos --------------------------------------------------------

int OnInit()
{
   if(InpAccount <= 0 || InpKey == "")
   {
      Alert("CopyAgent no arranca: faltan el número de cuenta o la clave local en los parámetros.");
      return INIT_PARAMETERS_INCORRECT;
   }
   if(!EventSetMillisecondTimer(10))
      return INIT_FAILED;
   g_next_attempt = 0;
   g_problem = "";
   g_alive = true;
   g_last_ack = GetTickCount64();
   g_streak = false;
   g_settled = false;
   for(int i = 0; i < ArraySize(g_requests); i++) // al cambiar de gráfico se conservan, pero no los eventos
      if(!g_requests[i].manage)                   // olvidar pronto la del panel dejaría pasar un cambio que la deshaga
         g_requests[i].sent_at = GetTickCount64() - RESULT_MS + REINIT_MS;
   return INIT_SUCCEEDED;
}

void OnDeinit(const int reason)
{
   EventKillTimer();
   Disconnect();
   Comment("");
}

void OnTimer()
{
   CheckRequests();
   if(g_socket == INVALID_HANDLE)
   {
      if(GetTickCount64() >= g_next_attempt)
         Connect();
   }
   else
      Attend();
   Watch();
}

void OnTradeTransaction(const MqlTradeTransaction &t, const MqlTradeRequest &request, const MqlTradeResult &result)
{
   g_dirty = true; // MT5 no garantiza el orden de estos eventos: solo provocan una foto
   if(t.type != TRADE_TRANSACTION_REQUEST || result.request_id == 0)
      return;
   for(int i = 0; i < ArraySize(g_requests); i++)
   {
      if(g_requests[i].id != result.request_id)
         continue;
      if(result.retcode == TRADE_RETCODE_PLACED)
         g_requests[i].order = result.order; // aún no es el final: lo dirá el historial
      else
         Complete(i, result.retcode, result.comment);
      return;
   }
}

//--- Conexión -------------------------------------------------------

// Lo que impide usar esta cuenta, o vacío.
string AccountProblem()
{
   if(AccountInfoInteger(ACCOUNT_LOGIN) != InpAccount)
      return "la cuenta abierta no es la de los parámetros";
   long mode = AccountInfoInteger(ACCOUNT_TRADE_MODE);
   if(mode == ACCOUNT_TRADE_MODE_REAL && !InpReal)
      return "la cuenta es real, no demo, y falta la autorización «Autorizo usar esta cuenta REAL» en los parámetros del EA";
   if(mode != ACCOUNT_TRADE_MODE_REAL && mode != ACCOUNT_TRADE_MODE_DEMO)
      return "la cuenta no es demo ni real";
   if(AccountInfoInteger(ACCOUNT_MARGIN_MODE) != ACCOUNT_MARGIN_MODE_RETAIL_HEDGING)
      return "la cuenta no es hedging";
   return "";
}

void Connect()
{
   g_next_attempt = GetTickCount64() + RETRY_MS;
   if(!TerminalInfoInteger(TERMINAL_CONNECTED))
   {
      Show("la terminal no está conectada al bróker"); // sus datos de cuenta aún no son fiables
      return;
   }
   string problem = AccountProblem();
   if(problem != "")
   {
      Show(problem);
      return;
   }
   ResetLastError();
   g_socket = SocketCreate();
   if(g_socket == INVALID_HANDLE || !SocketConnect(g_socket, "127.0.0.1", InpPort, 500))
   {
      int error = GetLastError();
      Disconnect();
      Show(error == 4014 ? "añade 127.0.0.1 en Opciones > Asesores Expertos > WebRequest"
                         : StringFormat("no hay coordinador en el puerto %d", InpPort));
      return;
   }
   SocketTimeouts(g_socket, 500, 500);
   g_heard = GetTickCount64();
   Send("{\"type\":\"hello\",\"version\":" + IntegerToString(PROTOCOL) + ",\"key\":" + JsonText(InpKey) +
        ",\"account\":\"" + IntegerToString(InpAccount) + "\",\"server\":" + JsonText(AccountInfoString(ACCOUNT_SERVER)) +
        ",\"role\":\"" + (InpRole == ROLE_MASTER ? "master" : "slave") + "\",\"demo\":" + (AccountInfoInteger(ACCOUNT_TRADE_MODE) == ACCOUNT_TRADE_MODE_DEMO ? "true" : "false") + ",\"hedging\":true,\"currency\":" +
        JsonText(AccountInfoString(ACCOUNT_CURRENCY)) + "}");
}

void Disconnect()
{
   if(g_socket != INVALID_HANDLE)
      SocketClose(g_socket);
   g_socket = INVALID_HANDLE;
   g_ready = false;
   g_confirmed = false;
   ArrayResize(g_buffer, 0);
   ForgetPanel();
}

bool Send(const string message)
{
   if(g_socket == INVALID_HANDLE)
      return false;
   uchar data[];
   int length = StringToCharArray(message + "\n", data, 0, WHOLE_ARRAY, CP_UTF8) - 1; // sin el cero final
   if(SocketSend(g_socket, data, length) == length)
      return true;
   Disconnect();
   return false;
}

void Attend()
{
   ulong now = GetTickCount64();
   if(!Receive() || now - MathMin(now, g_heard) > DOWN_MS || AccountProblem() != "")
   {
      Disconnect(); // cerrada, muda o con otra cuenta: se empieza de nuevo
      return;
   }
   if(!g_ready)
      return;
   WatchPrices();
   SendSymbols();
   SendResults();
   if(g_dirty || GetTickCount64() - g_last_snapshot >= SNAPSHOT_MS)
      SendSnapshot();
   SendClosed(); // lo del panel, siempre después de la foto
   SendCandles();
}

// Falso si hay que cerrar la conexión.
bool Receive()
{
   // Primero se lee: al cerrar, el coordinador puede haber dejado escrito el motivo.
   uint available = SocketIsReadable(g_socket);
   if(available == 0)
      return SocketIsConnected(g_socket);
   uchar data[];
   int count = SocketRead(g_socket, data, available, 10);
   if(count <= 0)
      return SocketIsConnected(g_socket);
   int size = ArraySize(g_buffer);
   if(size + count > MAX_BUFFER)
      return false;
   ArrayResize(g_buffer, size + count, 4096);
   ArrayCopy(g_buffer, data, size, 0, count);

   string lines[];
   int start = 0;
   for(int i = size; i < size + count; i++)
   {
      if(g_buffer[i] != '\n')
         continue;
      int n = ArraySize(lines);
      ArrayResize(lines, n + 1);
      lines[n] = CharArrayToString(g_buffer, start, i - start, CP_UTF8);
      start = i + 1;
   }
   if(start > 0)
      ArrayRemove(g_buffer, 0, start);
   for(int i = 0; i < ArraySize(lines); i++)
   {
      if(!Handle(lines[i]))
      {
         Print("Mensaje no válido del coordinador: ", lines[i]);
         return false;
      }
      if(g_socket == INVALID_HANDLE)
         return false;
   }
   return true;
}

// Falso si el mensaje no es válido.
bool Handle(const string text)
{
   JsonObject message;
   if(!message.Parse(text))
      return false;
   string type = message.Text("type");
   if(type == "refused")
   {
      string reason = message.Text("reason");
      Disconnect();
      g_next_attempt = GetTickCount64() + REFUSED_MS;
      Show("el coordinador rechaza esta terminal: " + reason);
      return true;
   }
   if(type == "welcome")
   {
      message.List("symbols", g_symbols);
      if(!message.Ok() || message.Text("version") != IntegerToString(PROTOCOL))
         return false;
      Welcome();
      return true;
   }
   if(!g_ready)
      return false;
   if(type == "ack")
   {
      g_confirmed = true;
      g_heard = GetTickCount64();
      g_last_ack = g_heard;
   }
   else if(type == "alert")
      Alert("Copiador: ", message.Text("text"));
   else if(type == "track")
   {
      message.List("positions", g_track_positions);
      message.List("magics", g_track_magics);
      message.List("since", g_track_since);
      g_dirty = true;
      return message.Ok() && ArraySize(g_track_magics) == ArraySize(g_track_since);
   }
   else if(type == "order")
      return Execute(message);
   else if(type == "manage")
      return Manage(message);
   else if(type == "symbols")
   {
      string names[];
      message.List("symbols", names);
      if(message.Ok())
         ChangeSymbols(names);
   }
   else if(type == "closed_since")
   {
      long since = (long)message.Id("since");
      if(message.Ok())
         AskClosed(since);
   }
   else if(type == "chart")
   {
      string names[];
      message.List("symbols", names);
      if(message.Ok())
         ChangeCharts(names);
   }
   else
      return false;
   return message.Ok();
}

void Welcome()
{
   g_ready = true;
   g_heard = GetTickCount64();
   g_dirty = true;
   g_symbols_sent = "";
   g_symbols_checked = 0;
   ArrayResize(g_track_positions, 0);
   ArrayResize(g_track_magics, 0);
   ArrayResize(g_track_since, 0);
   ArrayResize(g_price_times, ArraySize(g_symbols));
   ArrayResize(g_price_seen, ArraySize(g_symbols));
   for(int i = 0; i < ArraySize(g_symbols); i++)
   {
      g_price_times[i] = 0;
      g_price_seen[i] = 0;
   }
   ForgetPanel();
   g_problem = "";
   Print("Conectado al coordinador");
   Comment("Copiador: conectado como ", InpRole == ROLE_MASTER ? "maestra" : "seguidora",
           InpRole == ROLE_SLAVE && !InpTrade ? ". SIN autorización para copiar órdenes" : "");
}

// Muestra un problema de conexión una sola vez, aunque se repita cada segundo.
void Show(const string problem)
{
   if(problem == g_problem)
      return;
   g_problem = problem;
   Print("Sin copiador: ", problem);
   Comment("Copiador: SIN CONEXIÓN, ", problem);
}

void Watch()
{
   if(CoordinatorAlive())
      g_alive = true;
   else if(g_alive && GetTickCount64() - g_last_ack > DOWN_MS)
   {
      g_alive = false;
      Alert("Copiador parado en la cuenta ", IntegerToString(InpAccount), ": ",
            g_problem == "" ? "el coordinador no responde" : g_problem,
            ". Las posiciones siguen abiertas; las que no tengan SL están sin protección.");
   }
}

bool CoordinatorAlive() { return g_confirmed && GetTickCount64() - g_last_ack <= DOWN_MS; }

//--- Fotos ----------------------------------------------------------

string Num(const double value) { return DoubleToString(value, 8); }
string Bool(const bool value) { return value ? "true" : "false"; }
string Id(const ulong value) { return StringFormat("\"%I64u\"", value); }

// Los símbolos que siguen conservan la hora de su último precio: una apertura puede necesitarla ya.
void ChangeSymbols(const string &names[])
{
   int count = ArraySize(names);
   long times[];
   ulong seen[];
   ArrayResize(times, count);
   ArrayResize(seen, count);
   for(int i = 0; i < count; i++)
   {
      times[i] = 0;
      seen[i] = 0;
      for(int j = 0; j < ArraySize(g_symbols); j++)
         if(g_symbols[j] == names[i])
         {
            times[i] = g_price_times[j];
            seen[i] = g_price_seen[j];
         }
   }
   ArrayResize(g_symbols, count);
   ArrayResize(g_price_times, count);
   ArrayResize(g_price_seen, count);
   for(int i = 0; i < count; i++)
   {
      g_symbols[i] = names[i];
      g_price_times[i] = times[i];
      g_price_seen[i] = seen[i];
   }
   g_symbols_sent = "";
   g_symbols_checked = 0;
}

void SendSymbols()
{
   ulong now = GetTickCount64();
   if(g_symbols_checked != 0 && now - g_symbols_checked < SYMBOLS_MS)
      return;
   g_symbols_checked = now;
   string list = "";
   for(int i = 0; i < ArraySize(g_symbols); i++)
   {
      string name = g_symbols[i];
      SymbolSelect(name, true); // sin esto no llegan sus precios
      double contract = SymbolInfoDouble(name, SYMBOL_TRADE_CONTRACT_SIZE);
      if(contract <= 0 || SymbolInfoDouble(name, SYMBOL_VOLUME_STEP) <= 0)
         continue; // no existe en este bróker, o aún no ha llegado
      long filling = SymbolInfoInteger(name, SYMBOL_FILLING_MODE);
      list += (list == "" ? "" : ",") + "{\"name\":" + JsonText(name) + ",\"min\":" +
              Num(SymbolInfoDouble(name, SYMBOL_VOLUME_MIN)) + ",\"max\":" + Num(SymbolInfoDouble(name, SYMBOL_VOLUME_MAX)) +
              ",\"step\":" + Num(SymbolInfoDouble(name, SYMBOL_VOLUME_STEP)) + ",\"contract_size\":" + Num(contract) +
              ",\"fok\":" + Bool((filling & SYMBOL_FILLING_FOK) != 0) + ",\"ioc\":" +
              Bool((filling & SYMBOL_FILLING_IOC) != 0) + ",\"digits\":" + IntegerToString(SymbolInfoInteger(name, SYMBOL_DIGITS)) +
              ",\"tick_size\":" + Num(SymbolInfoDouble(name, SYMBOL_TRADE_TICK_SIZE)) + ",\"tick_value\":" +
              Num(SymbolInfoDouble(name, SYMBOL_TRADE_TICK_VALUE)) + "}";
   }
   if(g_symbols_sent != "" && list == g_symbols_sent && now - g_symbols_sent_at < SYMBOLS_MAX_MS)
      return;
   if(Send("{\"type\":\"symbols\",\"symbols\":[" + list + "]}"))
   {
      g_symbols_sent = list;
      g_symbols_sent_at = now;
   }
}

// La terminal tarda en notar que ha perdido la red, y mientras tanto repite el último precio.
void WatchPrices()
{
   MqlTick tick;
   for(int i = 0; i < ArraySize(g_symbols); i++)
   {
      if(!SymbolInfoTick(g_symbols[i], tick) || tick.time_msc == g_price_times[i])
         continue;
      if(g_price_times[i] != 0) // el primero que se ve puede ser antiguo
         g_price_seen[i] = GetTickCount64();
      g_price_times[i] = tick.time_msc;
   }
}

bool PriceIsFresh(const string symbol)
{
   WatchPrices();
   for(int i = 0; i < ArraySize(g_symbols); i++)
      if(g_symbols[i] == symbol)
         return g_price_seen[i] != 0 && GetTickCount64() - g_price_seen[i] <= PRICE_MS;
   return false;
}

void SendSnapshot()
{
   ulong now = GetTickCount64();
   long server_time = (long)TimeCurrent() * 1000;
   string positions = "", history = "";
   bool complete = false, known = false;
   // La terminal puede cambiar la lista mientras se lee: se vuelve a leer.
   for(int i = 0; i < 3 && !(complete && known); i++)
   {
      complete = ReadPositions(positions);
      known = ReadHistory(history);
   }
   if(!complete)
      return; // no se envía una lista a medias; se repite en el siguiente ciclo
   bool valid = known && TerminalInfoInteger(TERMINAL_CONNECTED) && AccountProblem() == "";
   Settle(valid, now, server_time);

   string in_flight = "";
   for(int i = 0; i < ArraySize(g_requests); i++)
      if(g_requests[i].critical)
         in_flight += (in_flight == "" ? "" : ",") + Id(g_requests[i].magic);

   string problem = TradeProblem();
   g_seq++;
   g_dirty = false;
   g_last_snapshot = now;
   Send("{\"type\":\"snapshot\",\"account\":\"" + IntegerToString(AccountInfoInteger(ACCOUNT_LOGIN)) +
        StringFormat("\",\"seq\":%I64u,\"taken_at\":%I64u,\"valid\":", g_seq, now) + Bool(valid) +
        ",\"trading_allowed\":" + Bool(problem == "") + ",\"trade_problem\":" + JsonText(problem) +
        ",\"server_time\":" + IntegerToString(server_time) +
        ",\"balance\":" + Num(AccountInfoDouble(ACCOUNT_BALANCE)) + ",\"pending_orders\":" + IntegerToString(OrdersTotal()) +
        ",\"positions\":[" + positions + "],\"in_flight\":[" + in_flight + "],\"history\":[" + history + "]}");
}

bool ReadPositions(string &list)
{
   list = "";
   int total = PositionsTotal();
   for(int i = 0; i < total; i++)
   {
      if(PositionGetTicket(i) == 0)
         return false;
      list += (i == 0 ? "" : ",") + "{\"id\":" + Id((ulong)PositionGetInteger(POSITION_IDENTIFIER)) + ",\"magic\":" +
              Id((ulong)PositionGetInteger(POSITION_MAGIC)) + ",\"symbol\":" + JsonText(PositionGetString(POSITION_SYMBOL)) +
              ",\"side\":\"" + (PositionGetInteger(POSITION_TYPE) == POSITION_TYPE_BUY ? "buy" : "sell") + "\",\"volume\":" +
              Num(PositionGetDouble(POSITION_VOLUME)) + ",\"price\":" + Num(PositionGetDouble(POSITION_PRICE_OPEN)) +
              ",\"sl\":" + Num(PositionGetDouble(POSITION_SL)) + ",\"tp\":" + Num(PositionGetDouble(POSITION_TP)) +
              ",\"opened_at\":" + IntegerToString(PositionGetInteger(POSITION_TIME_MSC)) + ",\"current\":" +
              Num(PositionGetDouble(POSITION_PRICE_CURRENT)) + ",\"profit\":" +
              Num(PositionGetDouble(POSITION_PROFIT) + PositionGetDouble(POSITION_SWAP)) + "}";
   }
   return total == PositionsTotal();
}

bool ReadHistory(string &list)
{
   list = "";
   for(int i = 0; i < ArraySize(g_track_positions); i++)
      if(!AddHistory((ulong)StringToInteger(g_track_positions[i]), list))
         return false;
   for(int i = 0; i < ArraySize(g_track_magics); i++)
   {
      datetime since = (datetime)(StringToInteger(g_track_since[i]) / 1000 - 2 * DAY);
      ulong position = 0;
      if(!FindOpening((ulong)StringToInteger(g_track_magics[i]), since, position))
         return false;
      if(position != 0 && !AddHistory(position, list))
         return false;
   }
   return true;
}

// Busca la posición que abrió ese magic; cero si no hay. Falso si no se pudo leer.
bool FindOpening(const ulong magic, const datetime since, ulong &position)
{
   position = 0;
   if(!HistorySelect(since, TimeCurrent() + 365 * DAY))
      return false;
   for(int i = HistoryDealsTotal() - 1; i >= 0; i--)
   {
      ulong deal = HistoryDealGetTicket(i);
      if(deal == 0)
         return false;
      if(HistoryDealGetInteger(deal, DEAL_ENTRY) == DEAL_ENTRY_IN && (ulong)HistoryDealGetInteger(deal, DEAL_MAGIC) == magic)
      {
         position = (ulong)HistoryDealGetInteger(deal, DEAL_POSITION_ID);
         return true;
      }
   }
   return true;
}

bool AddHistory(const ulong position, string &list)
{
   if(!HistorySelectByPosition(position))
      return false;
   double in = 0, out = 0;
   ulong magic = 0;
   for(int i = 0; i < HistoryDealsTotal(); i++)
   {
      ulong deal = HistoryDealGetTicket(i);
      if(deal == 0)
         return false;
      double volume = HistoryDealGetDouble(deal, DEAL_VOLUME);
      if(HistoryDealGetInteger(deal, DEAL_ENTRY) != DEAL_ENTRY_IN)
      {
         out += volume;
         continue;
      }
      if(in == 0) // las siguientes entradas, como la de un swap, pueden no llevarlo
         magic = (ulong)HistoryDealGetInteger(deal, DEAL_MAGIC);
      in += volume;
   }
   if(in > 0) // si falta la entrada, el historial aún no está completo
      list += (list == "" ? "" : ",") + "{\"position\":" + Id(position) + ",\"magic\":" + Id(magic) +
              ",\"volume_in\":" + Num(in) + ",\"volume_out\":" + Num(out) + "}";
   return true;
}

// El mismo criterio que usa el coordinador: 5 segundos seguidos y un precio nuevo.
void Settle(const bool valid, const ulong now, const long server_time)
{
   if(!valid)
   {
      g_streak = false;
      g_settled = false;
      return;
   }
   if(!g_streak || now - g_streak_last > DOWN_MS)
   {
      g_streak = true;
      g_settled = false;
      g_streak_start = now;
      g_first_price = server_time;
   }
   else if(now - g_streak_start >= SETTLE_MS && server_time > g_first_price)
      g_settled = true;
   g_streak_last = now;
}

//--- Panel ----------------------------------------------------------

void ForgetPanel()
{
   string none[];
   ArrayResize(none, 0);
   ChangeCharts(none);
   AskClosed(-1);
   ArrayResize(g_late, 0);
}

// Sustituye a la petición anterior; -1 la olvida.
void AskClosed(const long since)
{
   g_closed_since = since;
   g_closed_listed = false;
   g_closed_next = 0;
   g_closed_list = "";
   g_closed_count = 0;
   g_closed_retry = 0;
   ArrayResize(g_closed_left, 0);
}

// Contesta poco a poco: leer cientos de posiciones de una vez retrasaría la copia.
void SendClosed()
{
   // Recién conectada al bróker, la terminal puede dar por bueno un historial aún vacío.
   ulong now = GetTickCount64();
   if(g_closed_since < 0 || now < g_closed_retry || !g_streak || now - g_streak_start < SETTLE_MS)
      return;
   ulong started = GetMicrosecondCount();
   if(!g_closed_listed && !ListClosed())
   {
      g_closed_retry = now + CLOSED_RETRY;
      return;
   }
   g_closed_listed = true;
   int total = ArraySize(g_closed_ids);
   for(int i = 0; i < CLOSED_READ && g_closed_next < total && g_closed_count < CLOSED_SEND &&
                  GetMicrosecondCount() - started < CLOSED_US; i++)
   {
      ulong position = g_closed_ids[g_closed_next];
      g_closed_next++;
      bool incomplete = false;
      bool read = ReadClosed(position, incomplete);
      if(read && !incomplete)
         StopWaiting(position);
      if(read && (!incomplete || !WaitFor(position)))
         continue;
      int left = ArraySize(g_closed_left);
      ArrayResize(g_closed_left, left + 1);
      g_closed_left[left] = position;
      if(!read)
      {
         g_closed_retry = now + CLOSED_RETRY;
         break;
      }
   }
   bool last = g_closed_next >= total;
   bool done = last && ArraySize(g_closed_left) == 0;
   string positions = g_closed_list;
   bool send = done || g_closed_count >= CLOSED_SEND || (last && g_closed_count > 0);
   if(send)
   {
      g_closed_list = "";
      g_closed_count = 0;
   }
   if(done)
      g_closed_since = -1;
   else if(last) // otra vuelta, solo con las que faltan
   {
      int left = ArraySize(g_closed_left);
      ArrayResize(g_closed_ids, left);
      ArrayCopy(g_closed_ids, g_closed_left, 0, 0, left);
      ArrayResize(g_closed_left, 0);
      g_closed_next = 0;
      g_closed_retry = now + CLOSED_RETRY;
   }
   if(send)
      Send("{\"type\":\"closed\",\"done\":" + Bool(done) + ",\"positions\":[" + positions + "]}");
}

// Falso si ya se esperó bastante a que el historial la tenga completa.
bool WaitFor(const ulong position)
{
   int count = ArraySize(g_late);
   for(int i = 0; i < count; i++)
   {
      if(g_late[i].position != position)
         continue;
      if(g_late[i].since == 0)
         return false;
      if(GetTickCount64() - g_late[i].since <= CLOSED_MS)
         return true;
      g_late[i].since = 0;
      Print("El historial no tiene completa la posición ", IntegerToString((long)position), ": no se informa de ella");
      return false;
   }
   ArrayResize(g_late, count + 1);
   g_late[count].position = position;
   g_late[count].since = GetTickCount64();
   return true;
}

void StopWaiting(const ulong position)
{
   for(int i = ArraySize(g_late) - 1; i >= 0; i--)
      if(g_late[i].position == position)
         ArrayRemove(g_late, i, 1);
}

// Apunta las posiciones con alguna salida desde esa hora. Falso si no se pudo leer.
bool ListClosed()
{
   ArrayResize(g_closed_ids, 0);
   if(!HistorySelect((datetime)(g_closed_since / 1000), TimeCurrent() + 365 * DAY))
      return false;
   ulong ids[];
   int count = 0;
   int total = HistoryDealsTotal();
   ArrayResize(ids, total);
   for(int i = 0; i < total; i++)
   {
      ulong deal = HistoryDealGetTicket(i);
      if(deal == 0)
         return false;
      ulong position = (ulong)HistoryDealGetInteger(deal, DEAL_POSITION_ID);
      if(position == 0 || HistoryDealGetInteger(deal, DEAL_ENTRY) == DEAL_ENTRY_IN ||
         HistoryDealGetInteger(deal, DEAL_TIME_MSC) < g_closed_since) // sin posición: ingresos y retiradas
         continue;
      ids[count] = position;
      count++;
   }
   ArrayResize(ids, count);
   if(count > 0)
      ArraySort(ids);
   int unique = 0;
   ArrayResize(g_closed_ids, count);
   for(int i = 0; i < count; i++)
   {
      if(i > 0 && ids[i] == ids[i - 1])
         continue; // cerrada en varias partes
      g_closed_ids[unique] = ids[i];
      unique++;
   }
   ArrayResize(g_closed_ids, unique);
   return true;
}

// Añade la posición a las leídas si está cerrada entera. Falso si no se pudo leer.
bool ReadClosed(const ulong position, bool &incomplete)
{
   if(!HistorySelectByPosition(position))
      return false;
   double in = 0, out = 0, in_value = 0, out_value = 0, profit = 0;
   long opened_at = 0, closed_at = 0, reason = 0;
   ulong magic = 0;
   string symbol = "", side = "";
   for(int i = 0; i < HistoryDealsTotal(); i++)
   {
      ulong deal = HistoryDealGetTicket(i);
      if(deal == 0)
         return false;
      double volume = HistoryDealGetDouble(deal, DEAL_VOLUME);
      double value = volume * HistoryDealGetDouble(deal, DEAL_PRICE);
      long time = HistoryDealGetInteger(deal, DEAL_TIME_MSC);
      profit += HistoryDealGetDouble(deal, DEAL_PROFIT) + HistoryDealGetDouble(deal, DEAL_SWAP) +
                HistoryDealGetDouble(deal, DEAL_COMMISSION) + HistoryDealGetDouble(deal, DEAL_FEE);
      if(HistoryDealGetInteger(deal, DEAL_ENTRY) != DEAL_ENTRY_IN)
      {
         out += volume;
         out_value += value;
         if(time >= closed_at)
         {
            closed_at = time;
            reason = HistoryDealGetInteger(deal, DEAL_REASON);
         }
         continue;
      }
      if(in == 0)
      {
         magic = (ulong)HistoryDealGetInteger(deal, DEAL_MAGIC);
         symbol = HistoryDealGetString(deal, DEAL_SYMBOL);
         side = HistoryDealGetInteger(deal, DEAL_TYPE) == DEAL_TYPE_BUY ? "buy" : "sell";
         opened_at = time;
      }
      in += volume;
      in_value += value;
   }
   if(in <= 0 || in - out > 0.0000001)
   {
      incomplete = !IsOpen(position); // si sigue abierta, solo se cerró en parte
      return true;
   }
   g_closed_list += (g_closed_list == "" ? "" : ",") + "{\"id\":" + Id(position) + ",\"magic\":" + Id(magic) +
                    ",\"symbol\":" + JsonText(symbol) + ",\"side\":\"" + side + "\",\"volume\":" + Num(in) +
                    ",\"price\":" + Num(in_value / in) + ",\"opened_at\":" + IntegerToString(opened_at) +
                    ",\"close_price\":" + Num(out_value / out) + ",\"closed_at\":" + IntegerToString(closed_at) +
                    ",\"profit\":" + Num(profit) + ",\"closed_by\":\"" + ClosedBy(reason) + "\"}";
   g_closed_count++;
   return true;
}

bool IsOpen(const ulong position)
{
   for(int i = PositionsTotal() - 1; i >= 0; i--)
      if(PositionGetTicket(i) != 0 && (ulong)PositionGetInteger(POSITION_IDENTIFIER) == position)
         return true;
   return false;
}

string ClosedBy(const long reason)
{
   if(reason == DEAL_REASON_CLIENT || reason == DEAL_REASON_MOBILE || reason == DEAL_REASON_WEB)
      return "user";
   if(reason == DEAL_REASON_SL)
      return "sl";
   if(reason == DEAL_REASON_TP)
      return "tp";
   if(reason == DEAL_REASON_EXPERT)
      return "expert";
   return reason == DEAL_REASON_SO ? "stop_out" : "other";
}

void ChangeCharts(const string &names[])
{
   int count = ArraySize(names);
   int before = ArraySize(g_charts);
   int handles[];
   bool slow[];
   ArrayResize(handles, count);
   ArrayResize(slow, count);
   bool changed = count != before;
   for(int i = 0; i < count; i++)
   {
      handles[i] = INVALID_HANDLE;
      slow[i] = false;
      int old = 0;
      while(old < before && g_charts[old].symbol != names[i])
         old++;
      if(old == before)
      {
         changed = true;
         continue;
      }
      handles[i] = g_charts[old].handle; // el que sigue conserva el suyo
      slow[i] = g_charts[old].slow;
      g_charts[old].handle = INVALID_HANDLE;
   }
   for(int i = 0; i < before; i++)
      if(g_charts[i].handle != INVALID_HANDLE)
         IndicatorRelease(g_charts[i].handle);
   ArrayResize(g_charts, count);
   for(int i = 0; i < count; i++)
   {
      SymbolSelect(names[i], true); // sin esto no llegan sus precios
      g_charts[i].symbol = names[i];
      g_charts[i].handle = handles[i];
      g_charts[i].next = 0;
      g_charts[i].slow = slow[i] && !changed;
      g_charts[i].all_at = 0;
      g_charts[i].all_bars = 0;
      g_charts[i].count = 0;
      g_charts[i].last = 0;
      g_charts[i].sent = "";
   }
}

// Un símbolo por ciclo, el que lleve más tiempo esperando.
void SendCandles()
{
   ulong now = GetTickCount64();
   int i = -1;
   for(int j = 0; j < ArraySize(g_charts); j++)
      if(!g_charts[j].slow && g_charts[j].next <= now && (i < 0 || g_charts[j].next < g_charts[i].next))
         i = j;
   if(i < 0)
      return;
   string symbol = g_charts[i].symbol;
   g_charts[i].next = now + CANDLES_MS;
   if(g_charts[i].handle == INVALID_HANDLE)
   {
      g_charts[i].handle = iMA(symbol, PERIOD_M1, 1, 0, MODE_SMA, PRICE_CLOSE);
      if(g_charts[i].handle == INVALID_HANDLE)
         g_charts[i].next = now + CANDLES_ALL_MS;
      return;
   }
   // Pedir velas que la terminal no tiene detendría el EA, y con él la copia, mientras las descarga.
   int bars = BarsCalculated(g_charts[i].handle);
   if(bars <= 0 || SeriesInfoInteger(symbol, PERIOD_M1, SERIES_SYNCHRONIZED) == 0)
      return;
   bool all = g_charts[i].all_at == 0 || (g_charts[i].count < CANDLES && bars > g_charts[i].all_bars &&
                                          now - g_charts[i].all_at >= CANDLES_ALL_MS);
   if(!all && g_charts[i].count == 0)
      return;
   MqlRates rates[];
   ulong started = GetTickCount64();
   int count = CopyRates(symbol, PERIOD_M1, 0, MathMin(all ? CANDLES : 2, bars), rates);
   ulong took = GetTickCount64() - started;
   if(took > CANDLES_SLOW)
   {
      g_charts[i].slow = true;
      Print("Velas de ", symbol, ": pedirlas tardó ", IntegerToString((long)took), " ms. No se piden más, para no retrasar la copia");
      return;
   }
   if(all)
      g_charts[i].all_at = now;
   if(count <= 0)
      return;
   if(all)
      g_charts[i].all_bars = bars;
   bool reset = all && count > g_charts[i].count;
   int first = reset ? 0 : MathMax(count - 2, 0);
   if(!reset && (long)rates[first].time * 1000 > g_charts[i].last)
   {
      g_charts[i].count = 0; // quedaría un hueco, como tras un corte: la próxima vez, todas
      g_charts[i].all_at = 0;
      return;
   }
   string list = "";
   for(int j = first; j < count; j++)
      list += (list == "" ? "" : ",") + "[" + IntegerToString((long)rates[j].time * 1000) + "," + Num(rates[j].open) + "," +
              Num(rates[j].high) + "," + Num(rates[j].low) + "," + Num(rates[j].close) + "]";
   if(!reset && list == g_charts[i].sent)
      return;
   if(!Send("{\"type\":\"candles\",\"symbol\":" + JsonText(symbol) + ",\"reset\":" + Bool(reset) +
            ",\"candles\":[" + list + "]}"))
      return;
   if(reset)
      g_charts[i].count = count;
   g_charts[i].last = (long)rates[count - 1].time * 1000;
   g_charts[i].sent = list;
}

//--- Órdenes --------------------------------------------------------

// Lo que impide enviar órdenes en esta terminal, o vacío.
string TradeProblem()
{
   if(InpRole == ROLE_MASTER && !InpManage)
      return "falta la autorización «Maestra: autorizo mover y cerrar desde el panel» en los parámetros del EA";
   if(InpRole == ROLE_SLAVE && !InpTrade)
      return "falta la autorización en los parámetros del EA";
   if(!TerminalInfoInteger(TERMINAL_CONNECTED))
      return "la terminal no está conectada al bróker";
   if(!TerminalInfoInteger(TERMINAL_TRADE_ALLOWED) || !MQLInfoInteger(MQL_TRADE_ALLOWED))
      return "el trading algorítmico está desactivado";
   if(!AccountInfoInteger(ACCOUNT_TRADE_ALLOWED) || !AccountInfoInteger(ACCOUNT_TRADE_EXPERT))
      return "la cuenta no permite operar con EA";
   return AccountProblem();
}

// Falso si el mensaje no es válido.
bool Execute(JsonObject &order)
{
   string command = order.Text("command");
   ulong magic = order.Id("magic");
   string number = order.Text("request");
   if(!order.Ok() || magic == 0)
      return false;
   Send("{\"type\":\"received\",\"magic\":" + Id(magic) + ",\"request\":" + number +
        StringFormat(",\"at\":%I64u}", GetTickCount64()));

   bool critical = command == "open" || command == "reduce";
   if(critical && WasSubmitted(magic, number))
   {
      Print("Orden repetida, no se envía: ", IntegerToString((long)magic), " petición ", number);
      return true; // sin resultado: decir "no enviada" sería falso
   }
   MqlTradeRequest request = {};
   request.magic = magic;
   string problem = InpRole == ROLE_MASTER ? "la maestra no copia" : TradeProblem();
   if(problem == "" && !CoordinatorAlive())
      problem = "el coordinador no responde";
   if(problem == "" && critical && CriticalPending())
      problem = "hay otra petición sin resultado";
   if(problem == "")
   {
      if(command == "open")
         problem = PrepareOpen(order, request);
      else if(command == "close" || command == "reduce")
         problem = PrepareClose(order, request, command == "reduce");
      else if(command == "change")
         problem = PrepareChange(order, request);
      else
         return false;
      if(!order.Ok())
         return false;
   }
   if(problem == "")
      problem = Submit(request, number, critical, false);
   if(problem != "")
      AddResult(magic, number, false, false, 0, problem);
   return true;
}

// Lo que pide el panel sobre una posición de la maestra: moverla o cerrarla. Falso si el mensaje no es válido.
bool Manage(JsonObject &order)
{
   string action = order.Text("action");
   string number = order.Text("request");
   ulong position = order.Id("position");
   if(!order.Ok() || (action != "change" && action != "close"))
      return false;
   MqlTradeRequest request = {};
   string problem = InpRole == ROLE_MASTER ? TradeProblem() : "una seguidora no se gestiona desde el panel";
   if(problem == "" && !CoordinatorAlive())
      problem = "el coordinador no responde";
   if(problem == "" && !IsOpen(position))
      problem = "la posición no existe";
   // Un cambio lleva el SL y el TP juntos: con otra petición en el bróker podría deshacer lo que hizo. Cerrar sí se puede.
   if(problem == "" && action == "change" && ManagePending())
      problem = "hay otra petición sin resultado";
   if(problem == "")
   {
      request.magic = (ulong)PositionGetInteger(POSITION_MAGIC); // IsOpen la deja seleccionada
      problem = action == "close" ? PrepareClose(order, request, false) : PrepareChange(order, request);
   }
   // Lo último antes de enviarla: después de caducar, el coordinador ya ha dicho que no se sabe si se hizo.
   if(problem == "" && !order.Has("expires_at"))
      problem = "la petición no dice cuándo caduca";
   if(problem == "" && GetTickCount64() > order.Id("expires_at"))
      problem = "la petición llegó caducada";
   if(problem == "")
      problem = Submit(request, number, false, true);
   if(problem != "")
      AddResult(request.magic, number, true, false, 0, problem);
   return true;
}

string PrepareOpen(JsonObject &order, MqlTradeRequest &request)
{
   request.action = TRADE_ACTION_DEAL;
   request.symbol = order.Text("symbol");
   string side = order.Text("side");
   string filling = order.Text("filling");
   request.type = side == "buy" ? ORDER_TYPE_BUY : ORDER_TYPE_SELL;
   request.type_filling = filling == "fok" ? ORDER_FILLING_FOK : ORDER_FILLING_IOC;
   int digits = (int)SymbolInfoInteger(request.symbol, SYMBOL_DIGITS);
   request.volume = order.Number("volume");
   request.sl = NormalizeDouble(order.Number("sl"), digits);
   request.tp = NormalizeDouble(order.Number("tp"), digits);
   double reference = order.Number("reference");
   double max_deviation = order.Number("max_deviation");
   ulong expires_at = order.Id("expires_at");
   if(!order.Ok() || (side != "buy" && side != "sell") || request.volume <= 0)
      return "orden incompleta";
   if(Vanishes(order.Number("sl"), digits) || Vanishes(order.Number("tp"), digits))
      return "el SL o el TP no es un precio posible";

   if(GetTickCount64() > expires_at)
      return "la orden llegó caducada";
   if(!g_settled)
      return "la terminal aún se está estabilizando";
   if(PositionsTotal() > 0 || OrdersTotal() > 0)
      return "la cuenta ya tiene posiciones u órdenes";
   ulong previous = 0;
   if(!FindOpening(request.magic, TimeCurrent() - 2 * DAY, previous))
      return "no se pudo leer el historial";
   if(previous != 0)
      return "esa operación ya figura en el historial";

   MqlTick tick;
   if(!SymbolInfoTick(request.symbol, tick) || tick.ask <= 0 || tick.bid <= 0)
      return "no hay precio de " + request.symbol;
   if(!PriceIsFresh(request.symbol))
      return "el precio de " + request.symbol + " no se actualiza";
   request.price = side == "buy" ? tick.ask : tick.bid;
   double worse = side == "buy" ? tick.ask - reference : reference - tick.bid;
   double point = SymbolInfoDouble(request.symbol, SYMBOL_POINT);
   if(worse > max_deviation + point / 100)
      return StringFormat("el precio es %s peor que el de la maestra", DoubleToString(worse, digits));
   if(point > 0) // solo cuenta en ejecución instantánea
      request.deviation = (ulong)MathMin(MathFloor((max_deviation - worse) / point + 0.01), 1000000.0);
   return "";
}

string PrepareClose(JsonObject &order, MqlTradeRequest &request, const bool partial)
{
   ulong position = order.Id("position");
   double remaining = partial ? order.Number("remaining") : 0;
   if(!order.Ok() || (partial && remaining <= 0))
      return "orden incompleta";
   if(!SelectPosition(position, request.magic))
      return "la posición no existe o no es de esta operación";
   request.action = TRADE_ACTION_DEAL;
   request.position = (ulong)PositionGetInteger(POSITION_TICKET);
   if(request.position == 0)
      return "la posición ya no existe"; // sin ticket, el cierre abriría otra al revés
   request.symbol = PositionGetString(POSITION_SYMBOL);
   request.volume = PositionGetDouble(POSITION_VOLUME);
   bool buy = PositionGetInteger(POSITION_TYPE) == POSITION_TYPE_BUY;
   if(partial)
   {
      double step = SymbolInfoDouble(request.symbol, SYMBOL_VOLUME_STEP);
      if(step <= 0)
         return "no hay datos de " + request.symbol;
      request.volume = NormalizeDouble(MathFloor((request.volume - remaining) / step + 0.001) * step, 8);
      if(request.volume <= 0)
         return "la posición ya tiene ese volumen o menos";
   }
   MqlTick tick;
   if(!SymbolInfoTick(request.symbol, tick))
      return "no hay precio de " + request.symbol;
   request.type = buy ? ORDER_TYPE_SELL : ORDER_TYPE_BUY;
   request.price = buy ? tick.bid : tick.ask;
   request.type_filling = Filling(request.symbol);
   request.deviation = 1000000; // un cierre no se detiene por el precio
   return "";
}

string PrepareChange(JsonObject &order, MqlTradeRequest &request)
{
   ulong position = order.Id("position");
   double sl = order.Has("sl") ? order.Number("sl") : -1;
   double tp = order.Has("tp") ? order.Number("tp") : -1;
   if(!order.Ok())
      return "orden incompleta";
   if(!SelectPosition(position, request.magic))
      return "la posición no existe o no es de esta operación";
   request.action = TRADE_ACTION_SLTP;
   request.position = (ulong)PositionGetInteger(POSITION_TICKET);
   if(request.position == 0)
      return "la posición ya no existe";
   request.symbol = PositionGetString(POSITION_SYMBOL);
   int digits = (int)SymbolInfoInteger(request.symbol, SYMBOL_DIGITS);
   if(Vanishes(sl, digits) || Vanishes(tp, digits))
      return "el SL o el TP no es un precio posible";
   // MT5 exige los dos: el que no se pide conserva el valor actual.
   request.sl = sl >= 0 ? NormalizeDouble(sl, digits) : PositionGetDouble(POSITION_SL);
   request.tp = tp >= 0 ? NormalizeDouble(tp, digits) : PositionGetDouble(POSITION_TP);
   return "";
}

// Al redondearlo quedaría en cero, que es no tener SL o TP.
bool Vanishes(const double price, const int digits) { return price != 0 && NormalizeDouble(price, digits) == 0; }

bool SelectPosition(const ulong id, const ulong magic)
{
   for(int i = PositionsTotal() - 1; i >= 0; i--)
      if(PositionGetTicket(i) != 0 && (ulong)PositionGetInteger(POSITION_IDENTIFIER) == id)
         return (ulong)PositionGetInteger(POSITION_MAGIC) == magic;
   return false;
}

ENUM_ORDER_TYPE_FILLING Filling(const string symbol)
{
   long modes = SymbolInfoInteger(symbol, SYMBOL_FILLING_MODE);
   if((modes & SYMBOL_FILLING_FOK) != 0)
      return ORDER_FILLING_FOK;
   if((modes & SYMBOL_FILLING_IOC) != 0)
      return ORDER_FILLING_IOC;
   return ORDER_FILLING_RETURN;
}

// Vacío si la orden salió hacia el bróker.
string Submit(MqlTradeRequest &request, const string number, const bool critical, const bool manage)
{
   if(InpRole == ROLE_MASTER && request.position == 0)
      return "la maestra nunca abre"; // última barrera: toda orden suya lleva una posición
   MqlTradeResult result = {};
   if(!OrderSendAsync(request, result))
      return StringFormat("la terminal no la envía, código %u %s", result.retcode, result.comment);
   int index = ArraySize(g_requests);
   ArrayResize(g_requests, index + 1);
   g_requests[index].magic = request.magic;
   g_requests[index].number = number;
   g_requests[index].id = result.request_id;
   g_requests[index].order = 0;
   g_requests[index].sent_at = GetTickCount64();
   g_requests[index].critical = critical;
   g_requests[index].manage = manage;
   if(critical)
   {
      int count = ArraySize(g_submitted);
      ArrayResize(g_submitted, count + 1);
      g_submitted[count] = OrderKey(request.magic, number);
   }
   g_dirty = true;
   return "";
}

string OrderKey(const ulong magic, const string number) { return StringFormat("%I64u:%s", magic, number); }

bool WasSubmitted(const ulong magic, const string number)
{
   for(int i = 0; i < ArraySize(g_submitted); i++)
      if(g_submitted[i] == OrderKey(magic, number))
         return true;
   return false;
}

bool CriticalPending()
{
   for(int i = 0; i < ArraySize(g_requests); i++)
      if(g_requests[i].critical)
         return true;
   return false;
}

bool ManagePending()
{
   for(int i = 0; i < ArraySize(g_requests); i++)
      if(g_requests[i].manage)
         return true;
   return false;
}

void CheckRequests()
{
   for(int i = ArraySize(g_requests) - 1; i >= 0; i--)
   {
      if(g_requests[i].order != 0 && HistoryOrderSelect(g_requests[i].order))
      {
         long state = HistoryOrderGetInteger(g_requests[i].order, ORDER_STATE);
         Complete(i, state == ORDER_STATE_FILLED ? TRADE_RETCODE_DONE :
                     state == ORDER_STATE_REJECTED ? TRADE_RETCODE_REJECT : TRADE_RETCODE_TIMEOUT, "según el historial");
      }
      else if(GetTickCount64() - g_requests[i].sent_at > RESULT_MS)
         Complete(i, TRADE_RETCODE_TIMEOUT, "sin respuesta del bróker");
   }
}

void Complete(const int index, const uint retcode, const string comment)
{
   AddResult(g_requests[index].magic, g_requests[index].number, g_requests[index].manage, true, retcode, comment);
   ArrayRemove(g_requests, index, 1);
   g_dirty = true;
}

void AddResult(const ulong magic, const string number, const bool manage, const bool sent, const uint retcode, const string reason)
{
   int count = ArraySize(g_results);
   ArrayResize(g_results, count + 1);
   if(manage)
      g_results[count] = "{\"type\":\"managed\",\"request\":" + number + ",\"sent\":" + Bool(sent) +
                         StringFormat(",\"retcode\":%u,\"reason\":", retcode) + JsonText(reason) + "}";
   else
      g_results[count] = "{\"type\":\"result\",\"magic\":" + Id(magic) + ",\"request\":" + number + ",\"sent\":" + Bool(sent) +
                         StringFormat(",\"retcode\":%u,\"at\":%I64u,\"reason\":", retcode, GetTickCount64()) +
                         JsonText(reason) + "}";
   if(!sent || (retcode != TRADE_RETCODE_DONE && retcode != TRADE_RETCODE_DONE_PARTIAL))
      Print("Petición ", number, " ", manage ? "del panel" : "de " + IntegerToString((long)magic), ": ",
            sent ? StringFormat("código %u ", retcode) : "no enviada, ", reason);
}

// Lo que no se pueda enviar ahora espera a la siguiente conexión.
void SendResults()
{
   while(ArraySize(g_results) > 0 && Send(g_results[0]))
      ArrayRemove(g_results, 0, 1);
}
//+------------------------------------------------------------------+

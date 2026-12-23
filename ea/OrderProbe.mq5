//+------------------------------------------------------------------+
//| OrderProbe: observa cómo responde MT5 a órdenes reales en DEMO.   |
//|                                                                    |
//| ENVÍA ÓRDENES. Solo arranca si la cuenta es demo, coincide con    |
//| el número y servidor escritos en los parámetros, es hedging y no  |
//| tiene posiciones ni órdenes. Toda apertura lleva SL.              |
//|                                                                    |
//| Secuencia: abrir, cambiar SL/TP, (cierre parcial), cerrar; abrir  |
//| con SL cercano y esperar a que salte; orden inválida a propósito. |
//| Nunca repite una orden sin respuesta. Al terminar se quita solo.  |
//+------------------------------------------------------------------+
#property version "1.00"

input long   InpAccount = 0;         // Número de la cuenta demo
input string InpServer  = "";        // Servidor, tal como aparece en MT5
input string InpSymbol  = "GOLD";    // Símbolo de prueba
input bool   InpSend    = false;     // Autorizo enviar órdenes en esta demo
input bool   InpPartial = false;     // Probar cierre parcial (abre 2 veces el lote mínimo)
input int    InpSlWait  = 180;       // Segundos de espera a que salte el SL

enum Step { OPEN_A, MODIFY_A, PARTIAL_A, CLOSE_A, OPEN_B, WAIT_SL, CLOSE_B, REJECT, RESCUE, FINISHED };

const ulong STEP_TIMEOUT_US   = 15000000;
const ulong RESCUE_TIMEOUT_US = 60000000;

Step   g_step = OPEN_A;
bool   g_sent = false;        // la acción del paso ya se envió
ulong  g_start = 0;           // inicio del paso, en microsegundos
uint   g_request = 0;
uint   g_retcode = 0;         // respuesta final del servidor; 0 = aún sin respuesta
ulong  g_magic = 0;
ulong  g_position = 0;        // identificador de la posición en curso
double g_sl = 0, g_tp = 0;
string g_failure = "";
bool   g_rescue_sent = false; // el cierre de emergencia se envía una sola vez

//--- Comprobaciones -------------------------------------------------

string Blocker()
{
   if(!InpSend)
      return "falta activar 'Autorizo enviar órdenes en esta demo'";
   if(AccountInfoInteger(ACCOUNT_TRADE_MODE) != ACCOUNT_TRADE_MODE_DEMO)
      return "la cuenta NO es demo";
   if(InpAccount <= 0 || AccountInfoInteger(ACCOUNT_LOGIN) != InpAccount)
      return "el número de cuenta no coincide";
   if(InpServer == "" || AccountInfoString(ACCOUNT_SERVER) != InpServer)
      return "el servidor no coincide; el de esta cuenta es '" + AccountInfoString(ACCOUNT_SERVER) + "'";
   if(AccountInfoInteger(ACCOUNT_MARGIN_MODE) != ACCOUNT_MARGIN_MODE_RETAIL_HEDGING)
      return "la cuenta no es hedging";
   if(_Symbol != InpSymbol)
      return "el gráfico no es de " + InpSymbol;
   if(!TerminalInfoInteger(TERMINAL_CONNECTED))
      return "la terminal no está conectada";
   if(!TerminalInfoInteger(TERMINAL_TRADE_ALLOWED) || !MQLInfoInteger(MQL_TRADE_ALLOWED))
      return "falta activar Trading algorítmico en la terminal o en el EA";
   if(!AccountInfoInteger(ACCOUNT_TRADE_ALLOWED) || !AccountInfoInteger(ACCOUNT_TRADE_EXPERT))
      return "la cuenta no permite operar con EA";
   if(SymbolInfoInteger(_Symbol, SYMBOL_TRADE_MODE) != SYMBOL_TRADE_MODE_FULL)
      return "el símbolo no admite operar ahora";
   return "";
}

int OnInit()
{
   string blocker = Blocker();
   if(blocker == "" && (PositionsTotal() > 0 || OrdersTotal() > 0))
      blocker = "la cuenta tiene posiciones u órdenes abiertas";
   if(blocker != "")
   {
      Alert("OrderProbe no arranca: ", blocker, ". No se ha enviado nada.");
      return INIT_FAILED;
   }
   MathSrand((int)GetTickCount());
   for(int i = 0; i < 5; i++)
      g_magic = (g_magic << 15) | (ulong)MathRand();
   g_magic &= 0x7FFFFFFFFFFFFFFF; // 63 bits: comprueba que el bróker conserva identificadores grandes
   if(!EventSetMillisecondTimer(10))
      return INIT_FAILED;
   PrintFormat("INICIO magic=%I64u lote_min=%g paso=%g nivel_stops=%d nivel_freeze=%d spread=%g ejecucion=%s llenado=%d",
               g_magic, MinLot(), SymbolInfoDouble(_Symbol, SYMBOL_VOLUME_STEP),
               SymbolInfoInteger(_Symbol, SYMBOL_TRADE_STOPS_LEVEL),
               SymbolInfoInteger(_Symbol, SYMBOL_TRADE_FREEZE_LEVEL), Spread(),
               EnumToString((ENUM_SYMBOL_TRADE_EXECUTION)SymbolInfoInteger(_Symbol, SYMBOL_TRADE_EXEMODE)),
               SymbolInfoInteger(_Symbol, SYMBOL_FILLING_MODE));
   return INIT_SUCCEEDED;
}

void OnDeinit(const int reason)
{
   EventKillTimer();
   if(g_step != FINISHED && FindPosition())
      Alert("OrderProbe se detuvo con su posición ABIERTA. Tiene SL; ciérrala a mano.");
}

//--- Secuencia ------------------------------------------------------

void OnTimer()
{
   if(g_step == FINISHED)
      return;
   if(!g_sent)
   {
      g_sent = true;
      g_retcode = 0;
      g_request = 0;
      g_start = GetMicrosecondCount();
      Print("PASO ", EnumToString(g_step));
      Act();
      return;
   }
   Check();
}

void Act()
{
   switch(g_step)
   {
      case OPEN_A:    Open(InpPartial ? 2 * MinLot() : MinLot(), WideDistance(), false); break;
      case MODIFY_A:  Modify(); break;
      case PARTIAL_A: Close(MinLot()); break;
      case CLOSE_A:
      case CLOSE_B:   Close(0); break;
      case OPEN_B:    Open(MinLot(), TightDistance(), false); break;
      case REJECT:    Open(MinLot(), WideDistance(), true); break;
      default:        break; // WAIT_SL solo espera
   }
}

void Check()
{
   ulong elapsed = GetMicrosecondCount() - g_start;
   bool rejected = g_retcode != 0 && g_retcode != TRADE_RETCODE_DONE &&
                   g_retcode != TRADE_RETCODE_PLACED && g_retcode != TRADE_RETCODE_DONE_PARTIAL;
   bool open = FindPosition();

   if(g_step == REJECT)
   {
      if(open)
         Fail("la orden inválida se ejecutó");
      else if(rejected)
         Finish();
      else if(elapsed > STEP_TIMEOUT_US)
         Fail("la orden inválida no tuvo respuesta");
      return;
   }
   if(rejected && g_step == RESCUE && g_rescue_sent)
   {
      Finish(); // no se insiste: Finish avisa si la posición sigue abierta
      return;
   }
   if(rejected && g_step != WAIT_SL && g_step != RESCUE)
   {
      Fail(StringFormat("rechazo %u", g_retcode));
      return;
   }

   switch(g_step)
   {
      case OPEN_A:
      case OPEN_B:
         if(open)
         {
            g_position = (ulong)PositionGetInteger(POSITION_IDENTIFIER);
            PrintFormat("VISTA posicion=%I64u magic_ok=%s volumen=%g sl=%g tp=%g us=%I64u", g_position,
                        (ulong)PositionGetInteger(POSITION_MAGIC) == g_magic ? "si" : "NO",
                        PositionGetDouble(POSITION_VOLUME), PositionGetDouble(POSITION_SL),
                        PositionGetDouble(POSITION_TP), elapsed);
            Next(g_step == OPEN_A ? MODIFY_A : WAIT_SL);
            return;
         }
         break;
      case MODIFY_A:
         if(open && Same(PositionGetDouble(POSITION_SL), g_sl) && Same(PositionGetDouble(POSITION_TP), g_tp))
         {
            PrintFormat("VISTO cambio de SL/TP us=%I64u", elapsed);
            Next(InpPartial ? PARTIAL_A : CLOSE_A);
            return;
         }
         break;
      case PARTIAL_A:
         if(open && PositionGetDouble(POSITION_VOLUME) < 1.5 * MinLot())
         {
            PrintFormat("VISTO cierre parcial, quedan %g us=%I64u", PositionGetDouble(POSITION_VOLUME), elapsed);
            Next(CLOSE_A);
            return;
         }
         break;
      case CLOSE_A:
      case CLOSE_B:
         if(!open && ReportClose(elapsed))
         {
            Next(g_step == CLOSE_A ? OPEN_B : REJECT);
            return;
         }
         break;
      case WAIT_SL:
         if(!open && ReportClose(elapsed))
         {
            Next(REJECT);
            return;
         }
         if(open && elapsed > (ulong)InpSlWait * 1000000)
         {
            Print("El SL no saltó a tiempo; se cierra la posición");
            Next(CLOSE_B);
            return;
         }
         if(open)
            return;
         if(elapsed < (ulong)InpSlWait * 1000000 + STEP_TIMEOUT_US)
            return;
         break;
      case RESCUE:
         if(open && !g_rescue_sent)
            Rescue(); // la posición apareció tarde
         if(!open && g_position != 0 && ReportClose(elapsed))
         {
            Finish();
            return;
         }
         if(elapsed > RESCUE_TIMEOUT_US)
            Finish();
         return;
      default:
         break;
   }
   if(elapsed > STEP_TIMEOUT_US)
      Fail("sin confirmación a tiempo");
}

void Next(Step step)
{
   g_step = step;
   g_sent = false;
}

// Un fallo no repite la orden: solo intenta cerrar, una vez, lo que haya quedado abierto.
void Fail(string why)
{
   g_failure = EnumToString(g_step) + ": " + why;
   Print("FALLO ", g_failure);
   if(g_step == CLOSE_A || g_step == CLOSE_B)
   {
      Finish(); // el cierre ya se intentó
      return;
   }
   g_step = RESCUE;
   g_sent = true;
   g_retcode = 0;
   g_start = GetMicrosecondCount();
   if(FindPosition())
      Rescue();
}

void Rescue()
{
   g_rescue_sent = true;
   g_position = (ulong)PositionGetInteger(POSITION_IDENTIFIER);
   Close(0);
}

void Finish()
{
   g_step = FINISHED;
   EventKillTimer();
   if(FindPosition())
      Alert("OrderProbe terminó con una posición ABIERTA. Tiene SL; ciérrala a mano. ", g_failure);
   else
      Alert("OrderProbe terminó", g_failure == "" ? " bien" : " con un fallo: " + g_failure, ". Sin posiciones suyas abiertas.");
   Print("FIN");
   ExpertRemove();
}

//--- Órdenes --------------------------------------------------------

void Open(double volume, double distance, bool invalid)
{
   MqlTradeRequest request = {};
   double ask = SymbolInfoDouble(_Symbol, SYMBOL_ASK);
   double bid = SymbolInfoDouble(_Symbol, SYMBOL_BID);
   request.action = TRADE_ACTION_DEAL;
   request.type = ORDER_TYPE_BUY;
   request.volume = volume;
   request.price = ask;
   request.sl = Price(invalid ? ask + distance : bid - distance); // un SL por encima del precio es inválido al comprar
   request.tp = invalid ? 0 : Price(ask + WideDistance());
   request.type_filling = Filling();
   request.deviation = 50;
   Send(request);
}

void Modify()
{
   if(!FindPosition())
   {
      Fail("la posición ya no está");
      return;
   }
   MqlTradeRequest request = {};
   double shift = WideDistance() / 4;
   g_sl = Price(PositionGetDouble(POSITION_SL) - shift);
   g_tp = Price(PositionGetDouble(POSITION_TP) + shift);
   request.action = TRADE_ACTION_SLTP;
   request.position = (ulong)PositionGetInteger(POSITION_TICKET);
   request.sl = g_sl;
   request.tp = g_tp;
   Send(request);
}

void Close(double volume) // 0 = toda la posición
{
   if(!FindPosition())
      return; // Check confirma en el historial cómo se cerró
   MqlTradeRequest request = {};
   request.action = TRADE_ACTION_DEAL;
   request.type = ORDER_TYPE_SELL;
   request.position = (ulong)PositionGetInteger(POSITION_TICKET);
   request.volume = volume > 0 ? volume : PositionGetDouble(POSITION_VOLUME);
   request.price = SymbolInfoDouble(_Symbol, SYMBOL_BID);
   request.type_filling = Filling();
   request.deviation = 50;
   Send(request);
}

void Send(MqlTradeRequest &request)
{
   string blocker = Blocker(); // se repite antes de cada orden
   if(blocker != "")
   {
      g_failure = blocker;
      Print("BLOQUEADO ", blocker);
      Finish();
      return;
   }
   request.symbol = _Symbol;
   request.magic = g_magic;
   MqlTradeResult result = {};
   ulong before = GetMicrosecondCount();
   bool accepted = OrderSendAsync(request, result);
   ulong took = GetMicrosecondCount() - before;
   g_request = result.request_id;
   PrintFormat("ENVIO aceptado=%s request_id=%u retcode=%u llamada_us=%I64u", accepted ? "si" : "no",
               result.request_id, result.retcode, took);
   if(!accepted)
      g_retcode = result.retcode != 0 ? result.retcode : TRADE_RETCODE_ERROR;
}

void OnTradeTransaction(const MqlTradeTransaction &t, const MqlTradeRequest &request, const MqlTradeResult &result)
{
   ulong elapsed = GetMicrosecondCount() - g_start;
   if(t.type == TRADE_TRANSACTION_REQUEST)
   {
      PrintFormat("EVENTO %s request_id=%u retcode=%u orden=%I64u deal=%I64u us=%I64u %s", EnumToString(t.type),
                  result.request_id, result.retcode, result.order, result.deal, elapsed, result.comment);
      if(result.request_id == g_request && g_request != 0)
         g_retcode = result.retcode;
      return;
   }
   PrintFormat("EVENTO %s orden=%I64u deal=%I64u posicion=%I64u volumen=%g precio=%g us=%I64u", EnumToString(t.type),
               t.order, t.deal, t.position, t.volume, t.price, elapsed);
}

//--- Consultas ------------------------------------------------------

bool FindPosition() // deja seleccionada la posición de esta prueba
{
   for(int i = PositionsTotal() - 1; i >= 0; i--)
      if(PositionGetTicket(i) != 0 && PositionGetString(POSITION_SYMBOL) == _Symbol &&
         (ulong)PositionGetInteger(POSITION_MAGIC) == g_magic)
         return true;
   return false;
}

// Que falte la posición no basta: el historial debe sumar tanto volumen de salida como de entrada.
bool ReportClose(ulong elapsed)
{
   if(!HistorySelectByPosition(g_position))
      return false;
   double in = 0, out = 0;
   ulong last = 0;
   for(int i = 0; i < HistoryDealsTotal(); i++)
   {
      ulong deal = HistoryDealGetTicket(i);
      double volume = HistoryDealGetDouble(deal, DEAL_VOLUME);
      if(HistoryDealGetInteger(deal, DEAL_ENTRY) == DEAL_ENTRY_IN)
         in += volume;
      else
      {
         out += volume;
         last = deal;
      }
   }
   if(last == 0 || out < in - MinLot() / 2)
      return false;
   PrintFormat("CERRADA posicion=%I64u motivo=%s magic_del_cierre=%I64d magic_ok=%s precio=%g us=%I64u", g_position,
               EnumToString((ENUM_DEAL_REASON)HistoryDealGetInteger(last, DEAL_REASON)),
               HistoryDealGetInteger(last, DEAL_MAGIC),
               (ulong)HistoryDealGetInteger(last, DEAL_MAGIC) == g_magic ? "si" : "NO",
               HistoryDealGetDouble(last, DEAL_PRICE), elapsed);
   return true;
}

double MinLot() { return SymbolInfoDouble(_Symbol, SYMBOL_VOLUME_MIN); }
double Spread() { return SymbolInfoDouble(_Symbol, SYMBOL_ASK) - SymbolInfoDouble(_Symbol, SYMBOL_BID); }
bool   Same(double a, double b) { return MathAbs(a - b) < _Point / 2; }

double StopsLevel() { return (double)SymbolInfoInteger(_Symbol, SYMBOL_TRADE_STOPS_LEVEL) * _Point; }
double WideDistance() { return MathMax(3 * StopsLevel(), 20 * Spread()) + 10 * _Point; }
double TightDistance() { return MathMax(1.2 * StopsLevel(), Spread()) + 10 * _Point; }

double Price(double value)
{
   double tick = SymbolInfoDouble(_Symbol, SYMBOL_TRADE_TICK_SIZE);
   return NormalizeDouble(MathRound(value / tick) * tick, _Digits);
}

ENUM_ORDER_TYPE_FILLING Filling()
{
   long modes = SymbolInfoInteger(_Symbol, SYMBOL_FILLING_MODE);
   if((modes & SYMBOL_FILLING_FOK) != 0)
      return ORDER_FILLING_FOK;
   if((modes & SYMBOL_FILLING_IOC) != 0)
      return ORDER_FILLING_IOC;
   return ORDER_FILLING_RETURN;
}
//+------------------------------------------------------------------+

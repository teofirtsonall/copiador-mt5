//+------------------------------------------------------------------+
//| TransportProbe: mide la conexión local con el programa Rust.      |
//| Responde "pong N" a cada "ping N". No contiene funciones de       |
//| trading: no puede abrir, modificar ni cerrar operaciones.         |
//|                                                                    |
//| Antes de usarlo: Herramientas > Opciones > Asesores Expertos,     |
//| permitir WebRequest y añadir 127.0.0.1 a la lista.                |
//+------------------------------------------------------------------+
#property version "1.00"

input int InpPort = 7801; // Puerto del programa Rust

int    g_socket = INVALID_HANDLE;
string g_pending = "";
ulong  g_next_attempt = 0;
int    g_last_error = 0;

int OnInit()
{
   if(!EventSetMillisecondTimer(10))
   {
      Print("No se pudo iniciar el temporizador. Error ", GetLastError());
      return INIT_FAILED;
   }
   return INIT_SUCCEEDED;
}

void OnDeinit(const int reason)
{
   EventKillTimer();
   Disconnect();
}

void OnTimer()
{
   if(g_socket == INVALID_HANDLE)
   {
      if(GetTickCount64() >= g_next_attempt)
         Connect();
      return;
   }
   if(!SocketIsConnected(g_socket))
   {
      Print("Conexión cerrada");
      Disconnect();
      return;
   }
   ReadAvailable();
}

void Connect()
{
   g_next_attempt = GetTickCount64() + 1000;
   ResetLastError();
   g_socket = SocketCreate();
   if(g_socket != INVALID_HANDLE && SocketConnect(g_socket, "127.0.0.1", InpPort, 500))
   {
      g_last_error = 0;
      Print("Conectado a 127.0.0.1:", InpPort);
      return;
   }
   int error = GetLastError();
   Disconnect();
   if(error == g_last_error)
      return; // el mismo fallo se avisa una sola vez
   g_last_error = error;
   if(error == 4014)
      Print("Error 4014: añade 127.0.0.1 a las direcciones permitidas en Opciones > Asesores Expertos");
   else
      Print("Sin conexión (error ", error, "). ¿Está en marcha transport_probe? Se reintenta cada segundo");
}

void Disconnect()
{
   if(g_socket != INVALID_HANDLE)
      SocketClose(g_socket);
   g_socket = INVALID_HANDLE;
   g_pending = "";
}

void ReadAvailable()
{
   uint available = SocketIsReadable(g_socket);
   if(available == 0)
      return;
   uchar data[];
   int count = SocketRead(g_socket, data, available, 10);
   if(count <= 0)
      return;
   g_pending += CharArrayToString(data, 0, count, CP_UTF8);

   int end;
   while((end = StringFind(g_pending, "\n")) >= 0)
   {
      string line = StringSubstr(g_pending, 0, end);
      g_pending = StringSubstr(g_pending, end + 1);
      if(StringFind(line, "ping ") == 0)
         Reply("pong " + StringSubstr(line, 5) + "\n");
   }
}

void Reply(const string text)
{
   uchar data[];
   int length = StringToCharArray(text, data, 0, WHOLE_ARRAY, CP_UTF8) - 1; // sin el cero final
   if(SocketSend(g_socket, data, length) != length)
   {
      Print("No se pudo responder. Error ", GetLastError());
      Disconnect();
   }
}
//+------------------------------------------------------------------+

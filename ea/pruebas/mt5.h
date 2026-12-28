// Lo justo de MQL5 para ejecutar CopyAgent.mq5 fuera de MT5, con un bróker simulado.
#pragma once
#define NOMINMAX
#include <winsock2.h>
#include <ws2tcpip.h>
#include <windows.h>
#include <algorithm>
#include <cmath>
#include <deque>
#include <iostream>
#include <map>
#include <mutex>
#include <sstream>
#include <string>
#include <thread>
#include <vector>
#undef Yield
#pragma comment(lib, "ws2_32.lib")

using std::string;
using uchar = unsigned char; using ushort = unsigned short; using uint = unsigned int;
using ulong = unsigned long long; using mql_long = long long; using datetime = long long;
#define long mql_long // en MQL5 siempre tiene 64 bits

template <class T> struct Array { std::conditional_t<std::is_same_v<T, bool>, std::deque<T>, std::vector<T>> v; T& operator[](size_t i) { return v.at(i); } const T& operator[](size_t i) const { return v.at(i); } };
template <class T> int ArraySize(const Array<T>& a) { return (int)a.v.size(); }
template <class T> int ArrayResize(Array<T>& a, int n, int = 0) { a.v.resize(n); return n; }
template <class T> void ArrayRemove(Array<T>& a, int from, int n) { a.v.erase(a.v.begin() + from, a.v.begin() + from + n); }
template <class T> void ArraySort(Array<T>& a) { std::sort(a.v.begin(), a.v.end()); }
template <class T> void ArrayCopy(Array<T>& d, const Array<T>& s, int to, int from, int n) { for (int i = 0; i < n; i++) d[to + i] = s[from + i]; }

// --- Texto
const int WHOLE_ARRAY = -1, CP_UTF8_ = 65001;
inline int StringLen(const string& s) { return (int)s.size(); }
inline ushort StringGetCharacter(const string& s, int i) { return (uchar)s.at(i); }
inline string StringSubstr(const string& s, int from, int n = -1) { return s.substr(from, n < 0 ? string::npos : n); }
inline void StringReplace(string& s, const string& a, const string& b) { for (size_t i = 0; (i = s.find(a, i)) != string::npos; i += b.size()) s.replace(i, a.size(), b); }
inline double StringToDouble(const string& s) { return atof(s.c_str()); }
inline long StringToInteger(const string& s) { return _strtoi64(s.c_str(), nullptr, 10); }
inline string IntegerToString(long v) { return std::to_string(v); }
template <class T> T raw(const T& v) { return v; }
inline const char* raw(const string& s) { return s.c_str(); }
template <class... A> string StringFormat(const char* f, const A&... a) { char b[4096]; snprintf(b, sizeof b, f, raw(a)...); return b; }
inline string DoubleToString(double v, int d) { return StringFormat("%.*f", d, v); }
inline string CharArrayToString(const Array<uchar>& a, int from, int n, int) { return string(a.v.begin() + from, a.v.begin() + from + n); }
inline int StringToCharArray(const string& s, Array<uchar>& a, int, int, int) { a.v.assign(s.begin(), s.end()); a.v.push_back(0); return (int)a.v.size(); }
template <class T> void write(std::ostream& o, const T& v) { o << v; }
template <class... A> string joined(const A&... a) { std::ostringstream o; (write(o, a), ...); return o.str(); }
inline std::vector<string> alerts;
template <class... A> void Print(const A&... a) { std::cerr << joined(a...) << std::endl; }
template <class... A> void Alert(const A&... a) { alerts.push_back(joined(a...)); std::cerr << "ALERTA " << alerts.back() << std::endl; }
template <class... A> void Comment(const A&...) {}
inline double NormalizeDouble(double v, int d) { double p = pow(10, d); return round(v * p) / p; }
#define MathFloor floor
template <class T> T MathMin(T a, T b) { return a < b ? a : b; }
template <class T> T MathMax(T a, T b) { return a > b ? a : b; }

// --- Constantes, con los valores de MQL5 cuando el protocolo depende de ellos
enum { INIT_SUCCEEDED = 0, INIT_FAILED = 1, INIT_PARAMETERS_INCORRECT = 32767 };
enum { ACCOUNT_LOGIN, ACCOUNT_TRADE_MODE, ACCOUNT_MARGIN_MODE, ACCOUNT_TRADE_ALLOWED, ACCOUNT_TRADE_EXPERT, ACCOUNT_SERVER, ACCOUNT_CURRENCY, ACCOUNT_BALANCE };
enum { ACCOUNT_TRADE_MODE_DEMO = 0, ACCOUNT_TRADE_MODE_REAL = 2, ACCOUNT_MARGIN_MODE_RETAIL_HEDGING = 2 };
enum { TERMINAL_CONNECTED, TERMINAL_TRADE_ALLOWED, MQL_TRADE_ALLOWED };
enum { SYMBOL_TRADE_CONTRACT_SIZE, SYMBOL_VOLUME_STEP, SYMBOL_VOLUME_MIN, SYMBOL_VOLUME_MAX, SYMBOL_POINT, SYMBOL_FILLING_MODE, SYMBOL_DIGITS, SYMBOL_TRADE_TICK_SIZE, SYMBOL_TRADE_TICK_VALUE };
enum { SYMBOL_FILLING_FOK = 1, SYMBOL_FILLING_IOC = 2 };
enum { POSITION_IDENTIFIER, POSITION_MAGIC, POSITION_SYMBOL, POSITION_TYPE, POSITION_VOLUME, POSITION_PRICE_OPEN, POSITION_SL, POSITION_TP, POSITION_TIME_MSC, POSITION_TICKET, POSITION_PRICE_CURRENT, POSITION_PROFIT, POSITION_SWAP };
enum { POSITION_TYPE_BUY, POSITION_TYPE_SELL };
enum { DEAL_ENTRY, DEAL_MAGIC, DEAL_POSITION_ID, DEAL_VOLUME, DEAL_TYPE, DEAL_REASON, DEAL_TIME_MSC, DEAL_SYMBOL, DEAL_PRICE, DEAL_PROFIT, DEAL_SWAP, DEAL_COMMISSION, DEAL_FEE };
enum { DEAL_ENTRY_IN, DEAL_ENTRY_OUT, DEAL_ENTRY_INOUT, DEAL_ENTRY_OUT_BY };
enum { DEAL_TYPE_BUY, DEAL_TYPE_SELL, DEAL_TYPE_BALANCE };
enum { DEAL_REASON_CLIENT, DEAL_REASON_MOBILE, DEAL_REASON_WEB, DEAL_REASON_EXPERT, DEAL_REASON_SL, DEAL_REASON_TP, DEAL_REASON_SO, DEAL_REASON_ROLLOVER };
enum { PERIOD_M1 = 1, SERIES_SYNCHRONIZED = 0, MODE_SMA = 0, PRICE_CLOSE = 1 };
const int INVALID_HANDLE = -1;
enum { ORDER_STATE, ORDER_STATE_FILLED = 4, ORDER_STATE_REJECTED = 5 };
enum { TRADE_TRANSACTION_DEAL_ADD = 6, TRADE_TRANSACTION_REQUEST = 10 };
enum ENUM_TRADE_ACTION { TRADE_ACTION_NONE, TRADE_ACTION_DEAL = 1, TRADE_ACTION_SLTP = 6 };
enum ENUM_ORDER_TYPE { ORDER_TYPE_BUY, ORDER_TYPE_SELL };
enum ENUM_ORDER_TYPE_FILLING { ORDER_FILLING_FOK, ORDER_FILLING_IOC, ORDER_FILLING_RETURN };
enum { TRADE_RETCODE_REJECT = 10006, TRADE_RETCODE_PLACED = 10008, TRADE_RETCODE_DONE, TRADE_RETCODE_DONE_PARTIAL, TRADE_RETCODE_TIMEOUT = 10012 };
struct MqlRates { datetime time; double open, high, low, close; long tick_volume; int spread; long real_volume; };
struct MqlTick { double bid = 0, ask = 0; long time_msc = 0; };
struct MqlTradeRequest { ENUM_TRADE_ACTION action; ulong magic, order; string symbol; double volume, price, sl, tp; ulong deviation; ENUM_ORDER_TYPE type; ENUM_ORDER_TYPE_FILLING type_filling; ulong position; };
struct MqlTradeResult { uint retcode; ulong deal, order; string comment; uint request_id; };
struct MqlTradeTransaction { int type; };
void OnTradeTransaction(const MqlTradeTransaction&, const MqlTradeRequest&, const MqlTradeResult&);

// --- Bróker simulado
struct Pos { ulong ticket, id, magic; string symbol; int type; double volume, price, sl, tp; long opened; };
struct Deal { ulong ticket, position, magic; int entry; double volume; long time; string symbol; int type; double price, profit, swap, commission, fee; int reason; };
struct Flight { ulong due; uint id; MqlTradeRequest request; };
struct Broker {
    std::vector<Pos> positions; std::vector<Deal> deals; std::vector<Flight> flights; std::map<ulong, int> orders;
    std::map<string, double> set = {{"login", 0}, {"real", 0}, {"netting", 0}, {"online", 1}, {"algo", 1}, {"balance", 1000}, {"price", 3600},
        {"latency", 150}, {"lose", 0}, {"code", 0}, {"placed", 0}, {"fill", 1}, {"blank", 0}, {"local", 0}, {"fok", 0}, {"exists", 1}, {"frozen", 0},
        {"swap", 0}, {"commission", 0}, {"fee", 0}, {"history", 1}, {"slow", 0}, {"bars", 100000}, {"minutes", 0}, {"lost", 0}, {"synced", 1}, {"copy_ms", 0}, {"indicator", 1}, {"gone", 0}, {"digits", 2}};
    int copies = 0, reads = 0, tried = 0, handle = 0; std::map<int, string> handles; // consultas hechas e indicadores abiertos
    ulong next = 1000; uint request = 0; int sent[8] = {}; double last_deviation = 0;
    bool on(const char* k) { return set.at(k) != 0; }
} inline broker;
// Dos horas por delante de la del PC, como la de un bróker.
inline long server_ms() {
    FILETIME t; GetSystemTimeAsFileTime(&t);
    return (long)((((ulong)t.dwHighDateTime << 32) + t.dwLowDateTime) / 10000 - 11644473600000ULL) + 7200000;
}
inline Pos* position(ulong id) { for (auto& p : broker.positions) if (p.id == id) return &p; return nullptr; }
// Las órdenes van por ticket, que en MT5 puede dejar de ser el identificador. Aquí nunca lo es.
inline Pos* by_ticket(ulong ticket) { for (auto& p : broker.positions) if (p.ticket == ticket) return &p; return nullptr; }

inline ulong broker_open(const string& s, int type, double v, double sl, double tp, ulong magic) {
    ulong id = ++broker.next; double price = broker.set["price"] + (type ? 0 : 0.2);
    broker.positions.push_back({++broker.next, id, magic, s, type, v, price, sl, tp, server_ms()});
    broker.deals.push_back({++broker.next, id, magic, DEAL_ENTRY_IN, v, server_ms(), s, type, price, 0, 0, broker.set["commission"], 0, magic ? DEAL_REASON_EXPERT : DEAL_REASON_CLIENT});
    return id;
}
inline bool broker_reduce(ulong id, double v, ulong magic, double profit = 0, double commission = 0, int reason = DEAL_REASON_CLIENT) {
    Pos* p = position(id);
    if (!p || v > p->volume + 1e-9) return false;
    p->volume = NormalizeDouble(p->volume - v, 8);
    broker.deals.push_back({++broker.next, id, magic, DEAL_ENTRY_OUT, v, server_ms(), p->symbol, 1 - p->type, broker.set["price"] + (p->type ? 0.2 : 0),
                            profit, broker.set["swap"], commission, broker.set["fee"], reason});
    if (p->volume <= 0) broker.positions.erase(broker.positions.begin() + (p - broker.positions.data()));
    return true;
}
// Un ingreso y una retirada: operaciones sin posición.
inline void broker_cash() {
    for (int entry : {DEAL_ENTRY_IN, DEAL_ENTRY_OUT})
        broker.deals.push_back({++broker.next, 0, 0, entry, 0, server_ms(), "", DEAL_TYPE_BALANCE, 0, entry ? -50.0 : 1000.0, 0, 0, 0, DEAL_REASON_CLIENT});
}
inline uint broker_execute(const MqlTradeRequest& r) {
    if (broker.on("code")) return (uint)broker.set["code"];
    if (r.action == TRADE_ACTION_SLTP) { Pos* p = by_ticket(r.position); if (!p) return 10036; if (p->sl == r.sl && p->tp == r.tp) return 10025; p->sl = r.sl; p->tp = r.tp; return 10009; }
    if (r.position) { Pos* p = by_ticket(r.position); return p && broker_reduce(p->id, r.volume, r.magic) ? 10009 : 10036; }
    double ask = broker.set["price"] + 0.2;
    if (r.type == ORDER_TYPE_BUY && r.sl > ask) return 10016;
    broker_open(r.symbol, r.type, NormalizeDouble(r.volume * broker.set["fill"], 2), r.sl, r.tp, r.magic);
    return broker.set["fill"] < 1 ? 10010 : 10009;
}
inline void broker_step() {
    if (!broker.on("online")) return;
    for (size_t i = 0; i < broker.flights.size();) {
        Flight f = broker.flights[i];
        if (GetTickCount64() < f.due) { i++; continue; }
        broker.flights.erase(broker.flights.begin() + i);
        uint code = broker_execute(f.request); ulong order = ++broker.next;
        broker.orders[order] = code == 10009 ? ORDER_STATE_FILLED : code == 10010 ? 2 : ORDER_STATE_REJECTED; // 2: cancelado el resto
        MqlTradeResult r{code, 0, order, "sim", f.id};
        OnTradeTransaction({TRADE_TRANSACTION_DEAL_ADD}, {}, {});
        if (broker.on("placed")) r.retcode = 10008;
        if (!broker.on("lose")) OnTradeTransaction({TRADE_TRANSACTION_REQUEST}, f.request, r);
    }
}
inline bool OrderSendAsync(const MqlTradeRequest& r, MqlTradeResult& out) {
    if (broker.on("local")) { out.retcode = 10016; return false; }
    broker.sent[r.action == TRADE_ACTION_SLTP ? 1 : r.position ? 2 : 0]++;
    broker.last_deviation = (double)r.deviation;
    out.request_id = ++broker.request; out.retcode = 10008;
    broker.flights.push_back({GetTickCount64() + (ulong)broker.set["latency"], out.request_id, r});
    return true;
}

// --- Consultas de la cuenta
// Sin precios nuevos, también se detiene la hora de TimeCurrent.
inline long last_price_ms() { static long last = 0; if (!broker.on("frozen")) last = server_ms(); return last; }
inline datetime TimeCurrent() { return last_price_ms() / 1000; }
inline string InpServerSim = "Demo";
inline long AccountInfoInteger(int k) {
    switch (k) { case ACCOUNT_LOGIN: return (long)broker.set["login"]; case ACCOUNT_TRADE_MODE: return broker.on("real") ? 2 : 0;
        case ACCOUNT_MARGIN_MODE: return broker.on("netting") ? 0 : 2; default: return 1; } }
inline string AccountInfoString(int k) { return k == ACCOUNT_SERVER ? InpServerSim : string("USD"); }
inline double AccountInfoDouble(int) { return broker.set["balance"]; }
inline long TerminalInfoInteger(int k) { return k == TERMINAL_CONNECTED ? broker.on("online") : broker.on("algo"); }
inline long MQLInfoInteger(int) { return 1; }
inline bool SymbolSelect(const string&, bool) { return true; }
inline double SymbolInfoDouble(const string&, int k) {
    if (!broker.on("exists")) return 0;
    switch (k) { case SYMBOL_TRADE_CONTRACT_SIZE: return 100; case SYMBOL_VOLUME_MAX: return 50; case SYMBOL_TRADE_TICK_VALUE: return 1; default: return 0.01; } }
inline long SymbolInfoInteger(const string&, int k) { return k == SYMBOL_DIGITS ? (long)broker.set.at("digits") : broker.on("fok") ? 3 : 2; }
inline bool SymbolInfoTick(const string&, MqlTick& t) { t.bid = broker.set["price"]; t.ask = t.bid + 0.2; t.time_msc = last_price_ms(); return true; }
inline ulong GetMicrosecondCount() { LARGE_INTEGER n, f; QueryPerformanceCounter(&n); QueryPerformanceFrequency(&f); return (ulong)((double)n.QuadPart * 1e6 / (double)f.QuadPart); }
inline int iMA(const string& s, int, int, int, int, int) { broker.tried++; if (!broker.on("indicator")) return INVALID_HANDLE; broker.handles[++broker.handle] = s; return broker.handle; }
inline bool IndicatorRelease(int h) { return broker.handles.erase(h) > 0; }
inline int BarsCalculated(int h) { return broker.handles.count(h) ? (int)broker.set["bars"] : -1; }
inline long SeriesInfoInteger(const string&, int, int) { return broker.on("synced"); }
// Velas inventadas que suben siempre; "bars" limita las que hay y "minutes" adelanta el reloj.
// Como en MT5, pedir lo que no hay detiene el EA mientras se descarga.
inline int CopyRates(const string&, int, int, int n, Array<MqlRates>& out) {
    broker.copies++;
    Sleep(!broker.on("synced") || n > broker.set["bars"] ? 3000 : (DWORD)broker.set["copy_ms"]);
    long now = last_price_ms() / 1000 + (long)broker.set["minutes"] * 60, last = now / 60;
    n = std::min(n, (int)broker.set["bars"]);
    out.v.clear();
    for (long m = last - n + 1; m <= last; m++) {
        double open = 3000 + (double)(m % 1000), close = open + (m == last ? (double)(last_price_ms() % 60000) / 60000 : 1);
        out.v.push_back({m * 60, open, close + 0.5, open - 0.5, close, 1, 20, 0});
    }
    return n; }

inline Pos selected;
inline int PositionsTotal() { return broker.on("blank") ? 0 : (int)broker.positions.size(); }
inline ulong PositionGetTicket(int i) { if (i >= PositionsTotal()) return 0; selected = broker.positions[i]; return selected.ticket; }
inline long PositionGetInteger(int k) {
    switch (k) { case POSITION_IDENTIFIER: return selected.id; case POSITION_MAGIC: return selected.magic; case POSITION_TYPE: return selected.type;
        case POSITION_TIME_MSC: return selected.opened; default: return broker.on("gone") ? 0 : selected.ticket; } }
inline double PositionGetDouble(int k) {
    switch (k) { case POSITION_VOLUME: return selected.volume; case POSITION_PRICE_OPEN: return selected.price; case POSITION_SL: return selected.sl; case POSITION_TP: return selected.tp;
        case POSITION_SWAP: return broker.set["swap"];
        case POSITION_PRICE_CURRENT: return broker.set["price"] + (selected.type ? 0.2 : 0);
        case POSITION_PROFIT: return (PositionGetDouble(POSITION_PRICE_CURRENT) - selected.price) * (selected.type ? -100 : 100) * selected.volume; default: return 0; } }
inline string PositionGetString(int) { return selected.symbol; }
inline int OrdersTotal() { return 0; }

inline std::vector<Deal> chosen;
// "slow": milisegundos por consulta; con "history" a cero, no se puede leer; "lost": posición cuya entrada aún no figura.
template <class F> bool choose(F wanted) {
    broker.reads++;
    if (broker.on("slow")) Sleep((DWORD)broker.set["slow"]);
    chosen.clear();
    if (!broker.on("history")) return false;
    if (!broker.on("blank")) for (auto& d : broker.deals) if (wanted(d) && (d.entry || d.position != (ulong)broker.set["lost"])) chosen.push_back(d);
    return true;
}
inline bool HistorySelect(datetime from, datetime to) { return choose([&](const Deal& d) { return d.time / 1000 >= from && d.time / 1000 <= to; }); }
inline bool HistorySelectByPosition(ulong id) { return choose([&](const Deal& d) { return d.position == id; }); }
inline int HistoryDealsTotal() { return (int)chosen.size(); }
inline ulong HistoryDealGetTicket(int i) { return chosen.at(i).ticket; }
inline const Deal& deal(ulong t) { for (auto& d : chosen) if (d.ticket == t) return d; throw std::runtime_error("deal"); }
inline long HistoryDealGetInteger(ulong t, int k) {
    const Deal& d = deal(t);
    switch (k) { case DEAL_ENTRY: return d.entry; case DEAL_MAGIC: return d.magic; case DEAL_TYPE: return d.type; case DEAL_REASON: return d.reason;
        case DEAL_TIME_MSC: return d.time; default: return d.position; } }
inline double HistoryDealGetDouble(ulong t, int k) {
    const Deal& d = deal(t);
    switch (k) { case DEAL_VOLUME: return d.volume; case DEAL_PRICE: return d.price; case DEAL_PROFIT: return d.profit; case DEAL_SWAP: return d.swap;
        case DEAL_COMMISSION: return d.commission; default: return d.fee; } }
inline string HistoryDealGetString(ulong t, int) { return deal(t).symbol; }
inline bool HistoryOrderSelect(ulong t) { return broker.orders.count(t) > 0; }
inline long HistoryOrderGetInteger(ulong t, int) { return broker.orders[t]; }

// --- Red y temporizador
inline int GetLastErrorSim() { return 0; }
inline void ResetLastError() {}
inline bool EventSetMillisecondTimer(int) { return true; }
inline void EventKillTimer() {}
inline int SocketCreate() { return (int)socket(AF_INET, SOCK_STREAM, IPPROTO_TCP); }
inline bool SocketConnect(int s, const string& host, int port, int) {
    sockaddr_in a{}; a.sin_family = AF_INET; a.sin_port = htons((u_short)port); inet_pton(AF_INET, host.c_str(), &a.sin_addr);
    return connect(s, (sockaddr*)&a, sizeof a) == 0; }
inline void SocketTimeouts(int, int, int) {}
inline void SocketClose(int s) { closesocket(s); }
inline uint SocketIsReadable(int s) { u_long n = 0; ioctlsocket(s, FIONREAD, &n); return n; }
inline bool SocketIsConnected(int s) {
    fd_set r; FD_ZERO(&r); FD_SET(s, &r); timeval t{0, 0};
    if (select(0, &r, nullptr, nullptr, &t) <= 0) return true;
    char c; return recv(s, &c, 1, MSG_PEEK) > 0; }
inline int SocketRead(int s, Array<uchar>& d, uint n, int) { d.v.resize(n); return recv(s, (char*)d.v.data(), n, 0); }
inline int SocketSend(int s, const Array<uchar>& d, uint n) { return send(s, (const char*)d.v.data(), n, 0); }
#define GetLastError GetLastErrorSim
#undef CP_UTF8
#define CP_UTF8 CP_UTF8_

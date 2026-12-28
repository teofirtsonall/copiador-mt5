// Ejecuta el EA y obedece por la entrada estándar a probar.py.
string status() {
    std::ostringstream o;
    o << "{\"positions\":[";
    for (size_t i = 0; i < broker.positions.size(); i++) {
        auto& p = broker.positions[i];
        o << (i ? "," : "") << "{\"id\":" << p.id << ",\"ours\":" << (p.magic ? "true" : "false") << ",\"volume\":" << p.volume
          << ",\"sl\":" << p.sl << ",\"tp\":" << p.tp << "}";
    }
    o << "],\"opens\":" << broker.sent[0] << ",\"changes\":" << broker.sent[1] << ",\"closes\":" << broker.sent[2]
      << ",\"copies\":" << broker.copies << ",\"reads\":" << broker.reads << ",\"tried\":" << broker.tried << ",\"handles\":" << broker.handles.size()
      << ",\"pending\":" << ArraySize(g_requests) << ",\"ready\":" << (g_ready ? "true" : "false")
      << ",\"settled\":" << (g_settled ? "true" : "false") << ",\"problem\":" << JsonText(g_problem) << ",\"alerts\":[";
    for (size_t i = 0; i < alerts.size(); i++) o << (i ? "," : "") << JsonText(alerts[i]);
    o << "]}";
    return o.str();
}

void command(const string& line) {
    std::istringstream in(line); string name; in >> name;
    auto num = [&] { double v = 0; in >> v; return v; };
    if (name == "open") { double v = num(), sl = num(), tp = num(), magic = num(); std::cout << broker_open("GOLD", (int)num(), v, sl, tp, (ulong)magic) << std::endl; }
    else if (name == "reduce") { ulong id = (ulong)num(); std::cout << broker_reduce(id, num(), 0) << std::endl; }
    else if (name == "deal") { ulong id = (ulong)num(); double v = num(), profit = num(), commission = num(); std::cout << broker_reduce(id, v, 0, profit, commission, (int)num()) << std::endl; }
    else if (name == "sltp") { Pos* p = position((ulong)num()); p->sl = num(); p->tp = num(); std::cout << 1 << std::endl; }
    else if (name == "cross") { Pos *a = position((ulong)num()), *b = position((ulong)num()); a->ticket = b->id; b->ticket = a->id; std::cout << 1 << std::endl; }
    else if (name == "set") { string key; in >> key; broker.set.at(key) = num(); std::cout << 1 << std::endl; return; }
    else if (name == "restart") { OnDeinit(0); std::cout << OnInit() << std::endl; }
    else if (name == "parse") { JsonObject o; string rest; std::getline(in >> std::ws, rest); std::cout << (o.Parse(rest) ? 1 : 0) << std::endl; }
    else if (name == "text") { JsonObject o; string key, rest; in >> key; std::getline(in >> std::ws, rest); o.Parse(rest); std::cout << o.Text(key) << std::endl; }
    else { std::cout << status() << std::endl; return; }
    if (name != "restart") OnTradeTransaction({TRADE_TRANSACTION_DEAL_ADD}, {}, {});
}

int main(int argc, char** argv) {
    WSADATA wsa; WSAStartup(MAKEWORD(2, 2), &wsa);
    timeBeginPeriod(1);
    InpRole = argv[1][0] == 'm' ? ROLE_MASTER : ROLE_SLAVE;
    InpAccount = atoll(argv[2]); InpKey = argv[3]; InpPort = atoi(argv[4]); InpTrade = argv[5][0] == '1';
    RESULT_MS = atoll(argv[6]); InpManage = argv[7][0] == '1'; InpReal = argv[8][0] == '1';
    broker.set["login"] = (double)InpAccount; broker_cash();
    std::mutex m; std::deque<string> lines; bool closed = false;
    std::thread([&] { string l; while (std::getline(std::cin, l)) { std::lock_guard<std::mutex> g(m); lines.push_back(l); } closed = true; }).detach();
    if (OnInit() != INIT_SUCCEEDED) return 2;
    while (!closed) {
        { std::lock_guard<std::mutex> g(m); while (!lines.empty()) { command(lines.front()); lines.pop_front(); } }
        broker_step(); OnTimer(); Sleep(10);
    }
    ExitProcess(0);
}

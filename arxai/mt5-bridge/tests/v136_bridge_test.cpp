// Offline checks for the v1.36 EA fixes. The functions under test are copied
// verbatim out of ReplitMT5BridgeEA_v136.mq5 by run_v136_bridge.py into
// v136_wire.inc; this file supplies test doubles only (no network, no broker).
#include <cmath>
#include <cstdio>
#include <iostream>
#include <map>
#include <string>
#include <vector>
using string = std::string;
using ushort = unsigned short;
using ulong = unsigned long;
enum { ORDER_SYMBOL, ORDER_TYPE, ORDER_VOLUME_CURRENT, ORDER_PRICE_OPEN };

int StringLen(const string &s) { return (int)s.size(); }
int StringFind(const string &s, const string &q, int start = 0) { auto n = s.find(q, start); return n == string::npos ? -1 : (int)n; }
string StringSubstr(const string &s, int start, int len = -1) { return s.substr(start, len < 0 ? string::npos : (size_t)len); }
ushort StringGetCharacter(const string &s, int i) { return (unsigned char)s.at(i); }
long StringToInteger(const string &s) { try { return std::stol(s); } catch (...) { return 0; } }
string IntegerToString(long n) { return std::to_string(n); }
bool MathIsValidNumber(double n) { return std::isfinite(n); }
double MathMin(double a, double b) { return a < b ? a : b; }
int StringTrimLeft(string &s) { size_t i = s.find_first_not_of(" \t\r\n"); s = i == string::npos ? "" : s.substr(i); return 0; }
int StringTrimRight(string &s) { size_t i = s.find_last_not_of(" \t\r\n"); s = i == string::npos ? "" : s.substr(0, i + 1); return 0; }
template <typename T, size_t N> int ArraySize(T (&)[N]) { return (int)N; }
string DoubleToString(double v, int d) { char b[64]; std::snprintf(b, sizeof b, "%.*f", d, v); return b; }
string JString(const string &v) { return "\"" + v + "\""; }
string JNumber(double v, int d = 2) { return MathIsValidNumber(v) ? DoubleToString(v, d) : "0.0"; }
string JULong(ulong v) { return IntegerToString((long)v); }
string IsoNow() { return "2026-12-05T12:00:00Z"; }
double JsonReadDouble(const string &json, const string &field) {
  string needle = "\"" + field + "\":"; int p = StringFind(json, needle);
  if (p < 0) return 0;
  p += StringLen(needle);
  try { return std::stod(json.substr(p)); } catch (...) { return 0; }
}

// Fake terminal order book + HTTP.
struct Order { ulong ticket; string symbol; long type; double volume; double price; };
std::vector<Order> orders;
std::map<int, bool> unreadable;
int selected = -1;
int OrdersTotal() { return (int)orders.size(); }
ulong OrderGetTicket(int i) {
  if (unreadable[i]) return 0;
  selected = i;
  return orders[i].ticket;
}
string OrderGetString(int) { return orders[selected].symbol; }
long OrderGetInteger(int) { return orders[selected].type; }
double OrderGetDouble(int k) { return k == ORDER_VOLUME_CURRENT ? orders[selected].volume : orders[selected].price; }
string postedPath, postedBody;
bool HttpPost(const string &path, const string &body, string &, const string &) { postedPath = path; postedBody = body; return true; }

double MaxLiveLot = 0.5;
double g_maxLiveLotCeiling = 0.0;
string g_allowedCommandTypes = "";

#include "v136_wire.inc"

int checks = 0;
void check(bool ok, const string &what) {
  ++checks;
  if (!ok) { std::cerr << "FAIL: " << what << "\n"; std::exit(1); }
}

int main() {
  // Self-update takes only a strictly newer version.
  check(ArxVersionNewer("1.37", "1.36"), "1.37 is newer");
  check(ArxVersionNewer("2.0", "1.36"), "2.0 is newer");
  check(ArxVersionNewer("1.36.1", "1.36"), "1.36.1 is newer");
  check(!ArxVersionNewer("1.36", "1.36"), "same version is not newer");
  check(!ArxVersionNewer("1.35", "1.36"), "older build is refused (v1.35 took it)");
  check(!ArxVersionNewer("1.29", "1.36"), "much older build is refused");
  check(!ArxVersionNewer("", "1.36"), "empty offer");
  check(!ArxVersionNewer("1.x", "1.36"), "non-numeric part");
  check(!ArxVersionNewer("1..37", "1.36"), "empty part");
  check(!ArxVersionNewer("1.37.", "1.36"), "trailing dot");
  check(!ArxVersionNewer("v1.37", "1.36"), "prefix");

  // Remote allow-list: a list naming nothing known refuses everything.
  g_allowedCommandTypes = ParseAllowedCommandTypesCsv("{\"allowedCommandTypes\":[\"CLOSE_LIVE_POSITION\"]}");
  check(g_allowedCommandTypes == "CLOSE_LIVE_POSITION", "known name kept");
  check(IsCommandTypeAllowedRemotely("CLOSE_LIVE_POSITION") && !IsCommandTypeAllowedRemotely("PLACE_LIVE_MARKET_ORDER"), "membership");
  g_allowedCommandTypes = ParseAllowedCommandTypesCsv("{\"allowedCommandTypes\":[\"PLACE_ORDER_TYPO\"]}");
  check(!IsCommandTypeAllowedRemotely("PLACE_LIVE_MARKET_ORDER") && !IsCommandTypeAllowedRemotely("CLOSE_LIVE_POSITION")
        && !IsCommandTypeAllowedRemotely("MODIFY_LIVE_SLTP"), "unknown-only list refuses all (v1.35 allowed all)");
  g_allowedCommandTypes = ParseAllowedCommandTypesCsv("{\"allowedCommandTypes\":[ ]}");
  check(IsCommandTypeAllowedRemotely("PLACE_LIVE_MARKET_ORDER"), "an empty list is still no restriction");
  g_allowedCommandTypes = ParseAllowedCommandTypesCsv("{\"maintenanceMode\":false}");
  check(IsCommandTypeAllowedRemotely("PLACE_LIVE_MARKET_ORDER"), "absent field is no restriction");

  // Remote lot ceiling: lowers, clears back to MaxLiveLot, never raises.
  ApplyLotCeiling("{\"maxLiveLotCeiling\":0.1}");
  check(EffectiveMaxLiveLot() == 0.1, "ceiling lowers");
  ApplyLotCeiling("{\"heartbeatPeriodSeconds\":5}");
  check(EffectiveMaxLiveLot() == 0.1, "absent field leaves it");
  ApplyLotCeiling("{\"maxLiveLotCeiling\":0}");
  check(EffectiveMaxLiveLot() == 0.5, "0 clears it (v1.35 could not)");
  ApplyLotCeiling("{\"maxLiveLotCeiling\":0.2}");
  ApplyLotCeiling("{\"maxLiveLotCeiling\":null}");
  check(EffectiveMaxLiveLot() == 0.5, "null clears it");
  ApplyLotCeiling("{\"maxLiveLotCeiling\":9}");
  check(EffectiveMaxLiveLot() == 0.5, "never above the compiled MaxLiveLot");

  // Demo pending-order list.
  orders = {{9001, "EURUSD", 2, 0.005, 1.095}, {9002, "Volatility 75 Index", 4, 0.001, 412345.5}};
  SendDemoPendingSnapshotNow();
  check(postedPath == "/api/mt5/demo-pending-snapshot", "route");
  check(StringFind(postedBody, "\"ticket\":9001") > 0 && StringFind(postedBody, "\"ticket\":9002") > 0, "tickets listed");
  check(StringFind(postedBody, "\"count\":2") > 0, "complete count");
  check(StringFind(postedBody, "\"volume\":0.00500000") > 0 && StringFind(postedBody, "\"volume\":0.00100000") > 0, "volumes keep 8 decimals");
  unreadable[1] = true;
  SendDemoPendingSnapshotNow();
  check(StringFind(postedBody, "\"ticket\":9002") < 0 && StringFind(postedBody, "\"count\":3") > 0, "an unreadable order makes the list incomplete (count != entries)");
  unreadable.clear(); orders.clear();
  SendDemoPendingSnapshotNow();
  check(StringFind(postedBody, "\"pending\":[]") > 0 && StringFind(postedBody, "\"count\":0") > 0, "flat book is a complete empty list");

  std::cout << checks << " v1.36 checks passed; zero broker/network calls.\n";
  return 0;
}

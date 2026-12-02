//+------------------------------------------------------------------+
//| ARX_SwapRates_ReadOnly.mq5                                       |
//| One-shot script: export the broker's swap table for ARX.         |
//|                                                                  |
//| SAFETY:                                                          |
//|  - READ-ONLY. It calls SymbolInfo* and AccountInfoString only.   |
//|  - It does NOT place, modify or close any order or position.     |
//|  - It makes no web request and needs no token.                   |
//|  - It does not write the account number.                         |
//|                                                                  |
//| OUTPUT:                                                          |
//|  MQL5/Files/ARX_ReadOnly_MarketData/swap-rates.json              |
//|  schema "arx.swap-rates.v1" (read by lib/risk/src/swap.ts).      |
//|                                                                  |
//| USAGE (owner):                                                   |
//|  1. Compile in MetaEditor.                                       |
//|  2. Drag it from Navigator > Scripts onto any chart. It runs     |
//|     once and prints the file path and symbol count.              |
//+------------------------------------------------------------------+
#property copyright "ARX AI"
#property version   "1.00"
#property strict
#property description "Read-only export of the broker's swap table (swap mode, long/short rates, triple day, tick value) to MQL5/Files/ARX_ReadOnly_MarketData/swap-rates.json. Places no orders."
#property script_show_inputs

input bool MarketWatchOnly = true;  // true: Market Watch symbols; false: every symbol the server offers

#define OUT_DIR  "ARX_ReadOnly_MarketData"
#define OUT_FILE "ARX_ReadOnly_MarketData\\swap-rates.json"

string JsonEscape(const string s)
{
   string r = s;
   StringReplace(r, "\\", "\\\\");
   StringReplace(r, "\"", "\\\"");
   return r;
}

string JStr(const string s)
{
   if(StringLen(s) == 0) return "null";
   return "\"" + JsonEscape(s) + "\"";
}

string JNum(const double v)
{
   if(!MathIsValidNumber(v)) return "null";
   return DoubleToString(v, 10);
}

string IsoUtcNow()
{
   MqlDateTime t;
   TimeToStruct(TimeGMT(), t);
   return StringFormat("%04d-%02d-%02dT%02d:%02d:%02dZ", t.year, t.mon, t.day, t.hour, t.min, t.sec);
}

string SymbolJson(const string sym)
{
   ENUM_SYMBOL_SWAP_MODE mode = (ENUM_SYMBOL_SWAP_MODE)SymbolInfoInteger(sym, SYMBOL_SWAP_MODE);
   ENUM_DAY_OF_WEEK triple   = (ENUM_DAY_OF_WEEK)SymbolInfoInteger(sym, SYMBOL_SWAP_ROLLOVER3DAYS);
   string o = "{";
   o += "\"symbol\":"        + JStr(sym) + ",";
   o += "\"swapMode\":"      + JStr(EnumToString(mode)) + ",";
   o += "\"swapLong\":"      + JNum(SymbolInfoDouble(sym, SYMBOL_SWAP_LONG)) + ",";
   o += "\"swapShort\":"     + JNum(SymbolInfoDouble(sym, SYMBOL_SWAP_SHORT)) + ",";
   o += "\"rollover3days\":" + JStr(EnumToString(triple)) + ",";
   o += "\"point\":"         + JNum(SymbolInfoDouble(sym, SYMBOL_POINT)) + ",";
   o += "\"digits\":"        + IntegerToString(SymbolInfoInteger(sym, SYMBOL_DIGITS)) + ",";
   o += "\"tickSize\":"      + JNum(SymbolInfoDouble(sym, SYMBOL_TRADE_TICK_SIZE)) + ",";
   o += "\"tickValue\":"     + JNum(SymbolInfoDouble(sym, SYMBOL_TRADE_TICK_VALUE)) + ",";
   o += "\"contractSize\":"  + JNum(SymbolInfoDouble(sym, SYMBOL_TRADE_CONTRACT_SIZE)) + ",";
   o += "\"currencyBase\":"  + JStr(SymbolInfoString(sym, SYMBOL_CURRENCY_BASE)) + ",";
   o += "\"currencyProfit\":"+ JStr(SymbolInfoString(sym, SYMBOL_CURRENCY_PROFIT)) + ",";
   o += "\"currencyMargin\":"+ JStr(SymbolInfoString(sym, SYMBOL_CURRENCY_MARGIN)) + ",";
   o += "\"bid\":"           + JNum(SymbolInfoDouble(sym, SYMBOL_BID)) + ",";
   o += "\"ask\":"           + JNum(SymbolInfoDouble(sym, SYMBOL_ASK));
   o += "}";
   return o;
}

void OnStart()
{
   int total = SymbolsTotal(MarketWatchOnly);
   if(total <= 0)
   {
      Print("ARX swap export: no symbols found (MarketWatchOnly=", MarketWatchOnly, "). Nothing written.");
      return;
   }

   string body = "{";
   body += "\"schema\":\"arx.swap-rates.v1\",";
   body += "\"readOnly\":true,";
   body += "\"exportedAtUtc\":" + JStr(IsoUtcNow()) + ",";
   body += "\"server\":" + JStr(AccountInfoString(ACCOUNT_SERVER)) + ",";
   body += "\"accountCurrency\":" + JStr(AccountInfoString(ACCOUNT_CURRENCY)) + ",";
   body += "\"marketWatchOnly\":" + (MarketWatchOnly ? "true" : "false") + ",";
   body += "\"symbols\":[";
   int written = 0;
   for(int i = 0; i < total; i++)
   {
      string sym = SymbolName(i, MarketWatchOnly);
      if(StringLen(sym) == 0) continue;
      if(written > 0) body += ",";
      body += SymbolJson(sym);
      written++;
   }
   body += "]}";

   FolderCreate(OUT_DIR);
   int h = FileOpen(OUT_FILE, FILE_WRITE | FILE_TXT | FILE_ANSI, '\t', CP_UTF8);
   if(h == INVALID_HANDLE)
   {
      Print("ARX swap export: could not open ", OUT_FILE, " (error ", GetLastError(), "). Nothing written.");
      return;
   }
   FileWriteString(h, body);
   FileClose(h);
   Print("ARX swap export: wrote ", written, " symbols to MQL5\\Files\\", OUT_FILE, ". Read-only; no orders were touched.");
}

double EffectiveMaxLiveLot()
{
   if(g_maxLiveLotCeiling > 0.0) return MathMin(MaxLiveLot, g_maxLiveLotCeiling);
   return MaxLiveLot;
}


bool IsCommandTypeAllowedRemotely(const string commandType)
{
   if(StringLen(g_allowedCommandTypes) == 0) return true;
   return (StringFind("," + g_allowedCommandTypes + ",", "," + commandType + ",") >= 0);
}


string ParseAllowedCommandTypesCsv(const string resp)
{
   int arrPos = StringFind(resp, "\"allowedCommandTypes\"");
   if(arrPos < 0) return "";
   int open = StringFind(resp, "[", arrPos);
   int close = StringFind(resp, "]", open);
   if(open < 0 || close < 0 || close <= open) return "";
   string body = StringSubstr(resp, open + 1, close - open - 1);
   string csv = "";
   // v1.36 — a non-empty list naming nothing this EA knows used to become ""
   // (= no restriction). It now refuses every command type.
   string trimmed = body; StringTrimLeft(trimmed); StringTrimRight(trimmed);
   string known[] = {
      "PLACE_LIVE_MARKET_ORDER", "PLACE_LIVE_PENDING_ORDER",
      "CLOSE_LIVE_POSITION", "MODIFY_LIVE_SLTP"
   };
   for(int i = 0; i < ArraySize(known); i++)
   {
      if(StringFind(body, known[i]) >= 0)
         csv += (StringLen(csv) == 0 ? "" : ",") + known[i];
   }
   if(StringLen(csv) == 0 && StringLen(trimmed) > 0) return "__ARX_NONE__";
   return csv;
}


long ArxVersionPart(const string v, int &pos)
{
   if(pos >= StringLen(v)) return 0;
   int dot = StringFind(v, ".", pos);
   string part = (dot < 0) ? StringSubstr(v, pos) : StringSubstr(v, pos, dot - pos);
   pos = (dot < 0) ? StringLen(v) : dot + 1;
   return StringToInteger(part);
}

// "1.36" vs "1.35": compare dot-separated numeric parts. An offer that is not
// digits separated by single dots is never newer.
bool ArxVersionNewer(const string offered, const string current)
{
   int n = StringLen(offered);
   if(n == 0) return false;
   bool partEmpty = true;
   for(int k = 0; k < n; k++)
   {
      ushort c = StringGetCharacter(offered, k);
      if(c == '.') { if(partEmpty) return false; partEmpty = true; continue; }
      if(c < '0' || c > '9') return false;
      partEmpty = false;
   }
   if(partEmpty) return false;
   int pa = 0, pb = 0;
   while(pa < StringLen(offered) || pb < StringLen(current))
   {
      long x = ArxVersionPart(offered, pa);
      long y = ArxVersionPart(current, pb);
      if(x != y) return x > y;
   }
   return false;
}


void SendDemoPendingSnapshotNow()
{
   int total = OrdersTotal();
   string items = "";
   int listed = 0;
   bool complete = true;
   for(int i = 0; i < total; i++)
   {
      ulong tk = OrderGetTicket(i);
      if(tk == 0) { complete = false; continue; }
      string row = "{";
      row += "\"ticket\":"    + JULong(tk)                                         + ",";
      row += "\"symbol\":"    + JString(OrderGetString(ORDER_SYMBOL))             + ",";
      row += "\"orderType\":" + IntegerToString(OrderGetInteger(ORDER_TYPE))      + ",";
      row += "\"volume\":"    + JNumber(OrderGetDouble(ORDER_VOLUME_CURRENT), 8)  + ",";
      row += "\"price\":"     + JNumber(OrderGetDouble(ORDER_PRICE_OPEN), 8);
      row += "}";
      if(listed > 0) items += ",";
      items += row;
      listed++;
   }
   int count = complete ? listed : total + 1; // never equal to the entries when incomplete
   string body = "{\"pending\":[" + items + "],\"count\":" + IntegerToString(count) + ",\"timestamp\":" + JString(IsoNow()) + "}";
   string resp;
   HttpPost("/api/mt5/demo-pending-snapshot", body, resp, "PEND");
}


void ApplyLotCeiling(const string resp)
{
   // v1.36 — a config that carries the field replaces the ceiling: > 0 sets it,
   // 0 / null clears it back to the compiled MaxLiveLot (v1.35 could never
   // clear a ceiling once set). Absent field: unchanged. Never above MaxLiveLot.
   if(StringFind(resp, "\"maxLiveLotCeiling\"") >= 0)
   {
      double mlc = JsonReadDouble(resp, "maxLiveLotCeiling");
      g_maxLiveLotCeiling = (MathIsValidNumber(mlc) && mlc > 0.0) ? mlc : 0.0; // applied via EffectiveMaxLiveLot()
   }

}

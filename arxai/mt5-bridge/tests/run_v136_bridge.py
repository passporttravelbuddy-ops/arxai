"""Offline checks for the ReplitMT5BridgeEA v1.36 fixes; no broker I/O.

Copies the fixed functions verbatim out of the EA source, compiles them against
test doubles (v136_bridge_test.cpp) and runs them. Also pins, by source, the
fixes that live inside larger handlers. MetaEditor compilation remains a
separate required release check.
"""
from pathlib import Path
import os
import re
import shutil
import subprocess
import tempfile

root = Path(__file__).resolve().parents[1]
ea = (root / 'ReplitMT5BridgeEA_v136.mq5').read_text()
compiler = shutil.which(os.environ.get('CXX', 'c++'))
if not compiler:
    raise SystemExit('C++ compiler required for MT5 offline behavior tests (no skip).')


def cut(start: str, end: str) -> str:
    a = ea.index(start)
    return ea[a:ea.index(end, a)]


ceiling = cut('   // v1.36 — a config that carries the field replaces the ceiling', '\n   // ── Behaviour flags')
wire = '\n'.join([
    cut('double EffectiveMaxLiveLot()', '// Membership test'),
    cut('bool IsCommandTypeAllowedRemotely(', '// True broker-session market-open check.'),
    cut('string ParseAllowedCommandTypesCsv(', '//+------'),
    cut('long ArxVersionPart(', 'void CheckForUpdateNow()'),
    cut('void SendDemoPendingSnapshotNow()', '//+------'),
    'void ApplyLotCeiling(const string resp)\n{\n' + ceiling + '\n}\n',
])

with tempfile.TemporaryDirectory(prefix='arx-v136-test-') as folder:
    folder = Path(folder)
    (folder / 'v136_wire.inc').write_text(wire)
    binary = folder / 'v136_bridge_test'
    subprocess.run([compiler, '-std=c++17', '-Wall', '-Wextra', '-Werror', '-Wno-unused-parameter',
                    '-I', str(folder), str(root / 'tests/v136_bridge_test.cpp'), '-o', str(binary)], check=True)
    print('ReplitMT5BridgeEA_v136.mq5:', end=' ', flush=True)
    subprocess.run([str(binary)], check=True)

# Source pins for fixes inside larger handlers.
code = '\n'.join(l for l in ea.splitlines() if not l.lstrip().startswith('//'))
assert re.search(r'#define ARX_EA_VERSION "1\.36"', ea), 'one version constant'
assert not re.search(r'"1\.3\d"', code.replace('#define ARX_EA_VERSION "1.36"', '').replace('#property version   "1.36"', '')), \
    'no other version literal (v1.35 reported 1.35 / 1.34 / 1.32)'
assert 'eaVersion=" + ARX_EA_VERSION' in ea, 'update check reports the real version'
assert '\\"reportedEaVersion\\":\\"%s\\"}' in ea and 'JString(brokerMsg),ARX_EA_VERSION);' in ea, 'live results report the real version'
market = cut('   if(commandType == "PLACE_LIVE_MARKET_ORDER")\n   {\n      resultKind="ENTRY";', 'else if(commandType == "CLOSE_LIVE_POSITION")')
assert market.index('if(side != "BUY" && side != "SELL")') < market.index('trade.Sell('), 'invalid side refused before any order'
assert 'REJECTED_INVALID_SIDE' in market
assert 'if(commandType == "PLACE_LIVE_MARKET_ORDER" && (side == "BUY" || side == "SELL"))' in ea, 'guard never maps a bad side to SELL'
assert '"supportsDealHistorySync\\":"   + JBool(false)' in ea, 'no deal-history claim without a loop'
assert '%.2f' not in cut('void PollAndExecuteLiveCommands()', 'void SyncLivePositionsNow()').replace('lot=%.2f', ''), 'live volumes keep 8 decimals'
assert 'JNumber(lot,  8)' in cut('void SendPositionsSnapshotNow()', '//+------'), 'position volumes keep 8 decimals'
pos = cut('void SendPositionsSnapshotNow()', '//+------')
assert pos.index('HttpPost("/api/mt5/sync-positions"') < pos.index('SendDemoPendingSnapshotNow();'), 'pending list only after positions landed'
assert 'ACCOUNT_TRADE_MODE) == ACCOUNT_TRADE_MODE_DEMO' in pos, 'pending list on demo accounts only'
print('ReplitMT5BridgeEA_v136.mq5: source pins passed.')

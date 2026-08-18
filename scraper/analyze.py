#!/usr/bin/env python3
"""analyze.py — data quality + pattern analysis for scraped Zillow data.
Usage: python analyze.py <properties.json> [--top N]"""
import json, sys, time
from collections import Counter, defaultdict

# Args: [properties.json] [--top N] — both forms accepted (path positional or --top flag)
args = sys.argv[1:]
path = 'properties_Austin_TX.json'
top_n = 10
i = 0
while i < len(args):
    if args[i] == '--top' and i + 1 < len(args):
        top_n = int(args[i + 1]); i += 2
    elif not args[i].startswith('--'):
        path = args[i]; i += 1
    else:
        i += 1

# retry a few times in case the scraper is mid-write
data = None
for i in range(10):
    try:
        data = json.load(open(path, encoding='utf-8'))
        break
    except Exception:
        time.sleep(2)
if data is None:
    print('could not read', path); sys.exit(1)

n = len(data)
print(f'=== SNAPSHOT: {n} records | {path} ===\n')

# ---- data quality ----
fields = ['price','beds','baths','sqft','pricePerSqft','homeType','daysOnZillow',
          'zestimate','lotAreaValue','taxAssessedValue','latitude','city','zip','isNewConstruction']
print('--- QUALITY: field completeness ---')
for f in fields:
    have = sum(1 for r in data if r.get(f) not in (None, '', 0) and r.get(f) is not False)
    pct = 100.0 * have / n if n else 0
    print(f'  {f:22} {have:6} ({pct:5.1f}%)')

# ---- city coverage ----
cities = Counter((r.get('city') or '?') for r in data)
print('\n--- COVERAGE: cities in region ---')
for c, cnt in cities.most_common(12):
    print(f'  {c:22} {cnt:5}')

# ---- price patterns ----
priced = [r for r in data if r.get('price') and r['price'] > 0]
prices = sorted(r['price'] for r in priced)
def pct(xs, p):
    if not xs: return None
    return xs[min(len(xs)-1, int(len(xs)*p))]
if prices:
    print(f'\n--- PRICE (n={len(priced)}) ---')
    print(f'  min ${prices[0]:,} | p10 ${pct(prices,.1):,} | median ${pct(prices,.5):,} | p90 ${pct(prices,.9):,} | max ${prices[-1]:,}')
    bands = [(0,100000),(100000,200000),(200000,300000),(300000,500000),(500000,750000),(750000,1000000),(1000000,None)]
    for lo, hi in bands:
        c = sum(1 for p in prices if p >= lo and (hi is None or p < hi))
        print(f'  ${lo:,}-{("$"+format(hi,",") if hi else "Any"):>10}: {c:5} ({100.0*c/len(prices):4.1f}%)')

# ---- $/sqft by home type ----
pps = [(r.get('homeType') or '?', r['pricePerSqft']) for r in data if r.get('pricePerSqft')]
by_type = defaultdict(list)
for t, v in pps: by_type[t].append(v)
print('\n--- $/SQFT by home type (median) ---')
for t, vs in sorted(by_type.items(), key=lambda kv: -len(kv[1])):
    vs_sorted = sorted(vs)
    med = vs_sorted[len(vs_sorted)//2]
    print(f'  {t:20} n={len(vs):5}  median ${med:,}/sqft')

# ---- beds / DOM / new construction ----
beds = Counter(r.get('beds') for r in data if r.get('beds'))
print('\n--- BEDS distribution ---')
for b in sorted(beds, key=lambda x: (x is None, x)):
    print(f'  {b}: {beds[b]}')
dom = [r['daysOnZillow'] for r in data if r.get('daysOnZillow')]
if dom:
    doms = sorted(dom)
    print(f'\n--- DAYS ON MARKET (n={len(dom)}) ---')
    print(f'  median {doms[len(doms)//2]}d | fresh (<30d): {sum(1 for d in dom if d<30)} ({100.0*sum(1 for d in dom if d<30)/len(dom):.0f}%) | stale (>90d): {sum(1 for d in dom if d>90)} ({100.0*sum(1 for d in dom if d>90)/len(dom):.0f}%)')
nc = sum(1 for r in data if r.get('isNewConstruction'))
print(f'  new construction: {nc} ({100.0*nc/n:.1f}%)')

# ---- DEAL PATTERN: price vs zestimate ----
devs = []
for r in priced:
    z = r.get('zestimate')
    if z and z > 0:
        devs.append((r['price'], z, (z - r['price']) / z * 100, r))
if devs:
    under = [d for d in devs if d[2] > 0]
    over = [d for d in devs if d[2] <= 0]
    print(f'\n--- DEAL PATTERN: list price vs zestimate (n={len(devs)}) ---')
    print(f'  priced UNDER zestimate: {len(under)} ({100.0*len(under)/len(devs):.0f}%) | at/over: {len(over)} ({100.0*len(over)/len(devs):.0f}%)')
    if under:
        under_sorted = sorted(under, key=lambda d: -d[2])
        med_dev = sorted(d[2] for d in under)[len(under)//2]
        print(f'  median deviation (under-priced): {med_dev:.1f}% below zestimate')
        print(f'  TOP {min(top_n, len(under_sorted))} teaser candidates:')
        for price, z, dev, r in under_sorted[:top_n]:
            print(f'    {dev:5.1f}% under | ${price:>10,} vs zest ${z:>10,} | {r.get("beds")}bd/{r.get("baths")}ba {r.get("sqft")}sqft | {(r.get("city") or "?")}, {(r.get("zip") or "?")} | {r.get("street") or "?"}')
    # sanity: crazy deviations
    crazy = [d for d in devs if abs(d[2]) > 60]
    print(f'  sanity: listings with >60% deviation: {len(crazy)} (check these)')

# ---- zips ----
zips = Counter((r.get('zip') or '?') for r in data)
print('\n--- TOP ZIPs by volume (median price) ---')
zip_price = defaultdict(list)
for r in priced:
    z = r.get('zip') or '?'
    zip_price[z].append(r['price'])
for z, cnt in zips.most_common(10):
    zp = sorted(zip_price.get(z, [0]))
    med = zp[len(zp)//2]
    print(f'  {z:8} n={cnt:4}  median ${med:,}')

# ---- suspicious ----
sus = [r for r in data if (r.get('price') and r['price'] < 10000) or (r.get('pricePerSqft') and (r['pricePerSqft'] > 1500 or r['pricePerSqft'] < 20))]
print(f'\n--- SUSPICIOUS records: {len(sus)} ---')
for r in sus[:8]:
    print(f'  ${r.get("price")} {r.get("beds")}bd {r.get("sqft")}sqft {r.get("pricePerSqft")}ppsqft | {r.get("address")}')

print('\nDONE')

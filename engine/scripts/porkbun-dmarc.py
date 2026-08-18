#!/usr/bin/env python3
"""Porkbun DNS helper: list, add DMARC TXT (delete conflicting CNAME first), verify."""
import json, sys, time, urllib.request

DOMAIN = 'apexrealtyintel.com'
API = 'https://api.porkbun.com/api/json/v3/'

def load_keys():
    env = {}
    for line in open('.env', encoding='utf-8'):
        if '=' in line:
            k, _, v = line.partition('=')
            env[k.strip()] = v.strip()
    return env['PORKBUN_API_KEY'], env['PORKBUN_SECRET_KEY']

def call(path, payload):
    req = urllib.request.Request(API + path, data=json.dumps(payload).encode(),
                                 headers={'Content-Type': 'application/json'})
    with urllib.request.urlopen(req, timeout=30) as r:
        return json.loads(r.read().decode())

def main():
    pk, sk = load_keys()
    base = {'apikey': pk, 'secretapikey': sk}

    # 1. list current records
    recs = call(f'dns/retrieve/{DOMAIN}', base).get('records', [])
    print('--- current records ---')
    for r in recs:
        name = r.get('name', '')
        show = (r.get('content') or '')[:60]
        flag = '  <-- _dmarc' if name.startswith('_dmarc') else ''
        print(f"id={r.get('id')} type={r.get('type'):6} name={name:45} content={show}{flag}")

    dmarc = [r for r in recs if r.get('name', '').startswith('_dmarc')]
    for r in dmarc:
        if r.get('type') == 'CNAME':
            print(f"--- deleting conflicting CNAME id={r.get('id')} ---")
            print(call(f"dns/delete/{DOMAIN}/{r.get('id')}", base))
        elif r.get('type') == 'TXT':
            print('--- TXT already exists at _dmarc:', (r.get('content') or '')[:80])
            return

    # 2. create TXT
    payload = dict(base, name='_dmarc', type='TXT',
                   content='v=DMARC1; p=none; rua=mailto:johan@apexrealtyintel.com', ttl='600')
    print('--- creating TXT _dmarc ---')
    print(call('dns/create/' + DOMAIN, payload))

    # 3. wait + verify via Cloudflare DoH
    time.sleep(8)
    import urllib.parse
    url = 'https://cloudflare-dns.com/dns-query?name=' + urllib.parse.quote('_dmarc.' + DOMAIN) + '&type=TXT'
    req = urllib.request.Request(url, headers={'Accept': 'application/dns-json'})
    with urllib.request.urlopen(req, timeout=30) as r:
        d = json.loads(r.read().decode())
    print('--- live DNS check (DoH) ---')
    for a in d.get('Answer', []):
        print(a.get('data'))

if __name__ == '__main__':
    main()

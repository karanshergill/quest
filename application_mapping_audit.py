#!/usr/bin/env python3
"""Read-only acceptance audit for a Quest map and an independent coverage inventory."""
import argparse
import base64
import hashlib
import json
import re
from pathlib import Path
import urllib.request


def audit(url, namespace, database, username, password, app, scope, inventory_path, handoff_path=None):
    for ident in (app,scope):
        if not re.fullmatch(r'[A-Za-z_][A-Za-z0-9_]*:[A-Za-z0-9_]+',ident): raise ValueError('Use a simple SurrealDB record ID')
    auth=base64.b64encode((username+':'+password).encode()).decode()
    headers={'Authorization':'Basic '+auth,'Surreal-NS':namespace,'Surreal-DB':database,'Accept':'application/json'}
    def sql(query):
        req=urllib.request.Request(url.rstrip('/')+'/sql',data=(query+';').encode(),headers=headers,method='POST')
        with urllib.request.urlopen(req,timeout=120) as resp: rows=json.load(resp)
        bad=[r for r in rows if r.get('status')!='OK']
        if bad: raise RuntimeError(str(bad)[:800])
        return rows[-1].get('result',[])
    def values(table): return sql('SELECT * FROM '+table)
    def byid(table): return {r['id']:r for r in values(table)}
    errors=[]
    inventory=json.loads(Path(inventory_path).read_text())
    if inventory.get('application')!=app or inventory.get('scope')!=scope:
        errors.append('Inventory application/scope differs from requested map')
    expect={(c['source_id'],c['context']):c for c in inventory['cases']}
    cases=sql('SELECT * FROM coverage_case WHERE application = '+app+' AND scope = '+scope)
    got={(c['source_id'],c['context']):c for c in cases}
    if set(expect)!=set(got): errors.append('Inventory keys differ: missing='+str(sorted(set(expect)-set(got)))+' extra='+str(sorted(set(got)-set(expect))))
    review=sql('RETURN fn::review_mapping('+app+','+scope+')')
    if isinstance(review,list): review=review[0]
    contexts=byid('observation_context')
    observations=byid('ui_observation')
    occurrences=byid('interaction_occurrence')
    artifacts=byid('artifact')
    claims=byid('claim')
    covers={(r['in'],r['out']) for r in values('covers')}
    supports=sorted(values('supported_by'),key=lambda x:x['id'])
    captures={(r['in'],r['out']) for r in values('captured_in')}
    paths={r['reference']:r for r in artifacts.values()}
    snapshot={'cases':sorted(cases,key=lambda x:x['id']),'claims':claims,'covers':sorted(covers),'supports':supports,'captures':sorted(captures),'contexts':contexts,'observations':observations,'occurrences':occurrences,'artifacts':artifacts}
    map_fingerprint=hashlib.sha256(json.dumps(snapshot,sort_keys=True,default=str).encode()).hexdigest()
    verified=set()
    def verify_artifact(aid,prefix):
        if aid in verified: return
        art=artifacts.get(aid)
        if art is None or art.get('application')!=app:
            errors.append(prefix+' has missing or cross-app artifact '+aid); return
        if art.get('availability')!='available' or not art.get('sha256'):
            errors.append(prefix+' has unavailable or unhashed artifact '+aid); return
        path=Path(art['reference'])
        if not path.is_file():
            errors.append(prefix+' is missing file '+str(path)); return
        digest=hashlib.sha256(path.read_bytes()).hexdigest()
        if digest!=art['sha256']:
            errors.append(prefix+' SHA-256 mismatch '+str(path)); return
        verified.add(aid)
    for key,c in got.items():
        e=expect.get(key)
        prefix=c['source_id']+' ['+c['context']+']'
        if e is None: continue
        for field in ('area','label'):
            if c.get(field)!=e.get(field): errors.append(prefix+' differs in '+field)
        if c.get('evidence',[])!=e.get('evidence',[]): errors.append(prefix+' evidence paths differ from independent inventory')
        refs=set(c.get('evidence_refs') or [])
        for path in e.get('evidence',[]):
            a=paths.get(path)
            if a is None or a['id'] not in refs:
                errors.append(prefix+' path not joined to typed artifact '+path)
            else: verify_artifact(a['id'],prefix)
        for aid in refs:
            if aid.startswith('artifact:'): verify_artifact(aid,prefix)
        if c['status']!='reconciled': continue
        if e.get('map_records') and set(c.get('map_records') or [])!=set(e['map_records']):
            errors.append(prefix+' maps different records from independent inventory')
        ctx=c.get('observed_context')
        if ctx not in contexts or contexts[ctx].get('application')!=app:
            errors.append(prefix+' has missing or cross-app context')
        if not refs: errors.append(prefix+' lacks typed evidence')
        supported=[]
        for link in supports:
            claim=claims.get(link['in'])
            evidence=observations.get(link['out']) or occurrences.get(link['out'])
            if not claim or not evidence: continue
            if claim.get('application')!=app or claim.get('standing')!='active' or claim.get('basis')!='observed': continue
            if evidence.get('context')!=ctx or link.get('context')!=ctx or link['out'] not in refs: continue
            supported.append((claim['id'],link['out']))
        for rid in c.get('map_records') or []:
            rows=sql('SELECT * FROM '+rid)
            if len(rows)!=1 or rows[0].get('application')!=app:
                errors.append(prefix+' missing or cross-app map record '+rid)
            if not any((claim,rid) in covers for claim,_ in supported):
                errors.append(prefix+' has no active observed claim covering '+rid+' with same-context case evidence')
        if not supported: errors.append(prefix+' has no active claim supported by its own context evidence')
        for aid in refs:
            if aid.startswith('artifact:') and not any((ev,aid) in captures for _,ev in supported):
                errors.append(prefix+' artifact not captured by supported observation '+aid)
    for a in artifacts.values():
        if a.get('application')==app: verify_artifact(a['id'],'application')
    validation_errors=list(errors)
    handoff=False
    if handoff_path:
        receipt=json.loads(Path(handoff_path).read_text())
        handoff=(receipt.get('application')==app and receipt.get('scope')==scope and receipt.get('result')=='pass' and bool(receipt.get('reviewer')) and bool(receipt.get('inventory_sha256')) and receipt['inventory_sha256']==hashlib.sha256(Path(inventory_path).read_bytes()).hexdigest() and receipt.get('map_fingerprint')==map_fingerprint)
        if not handoff: errors.append('Blind handoff receipt does not match inventory or lacks pass')
    else:
        errors.append('Independent blind handoff review missing')
    return {'application':app,'scope':scope,'coverage':{k:review['coverage'][k] for k in ('total','reconciled','observed_unmapped','unvisited','blocked','excluded')},'quest_gaps':review['quest_gaps'],'integrity_problems':review['integrity_problems'],'database_ready':review['db_ready'],'artifacts_verified':len(verified),'map_fingerprint':map_fingerprint,'evidence_valid':not validation_errors,'blind_handoff_pass':handoff,'acceptance_ready':review['db_ready'] and not errors and handoff,'errors':errors}


def main():
    p=argparse.ArgumentParser(description=__doc__)
    p.add_argument('--url',default='http://127.0.0.1:8000')
    p.add_argument('--namespace',required=True)
    p.add_argument('--database',required=True)
    p.add_argument('--username',default='root')
    p.add_argument('--password-file',type=Path,required=True)
    p.add_argument('--application',required=True)
    p.add_argument('--scope',required=True)
    p.add_argument('--inventory',type=Path,required=True)
    p.add_argument('--handoff-review',type=Path)
    a=p.parse_args()
    r=audit(a.url,a.namespace,a.database,a.username,a.password_file.read_text().strip(),a.application,a.scope,a.inventory,a.handoff_review)
    print(json.dumps(r,indent=2))
    raise SystemExit(0 if r['acceptance_ready'] else 2)
if __name__=='__main__': main()

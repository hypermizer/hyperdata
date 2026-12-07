#!/usr/bin/env python3
"""Bound local backup bytes before new dumps. Only remove confirmed remote replicas."""
import argparse,json,os,re,time
from pathlib import Path

PATTERN=re.compile(r'^(core|alerts)-\d{8}T\d{6}Z\.dump$|^screener-evidence-\d{8}\.dump$|^config-\d{8}T\d{6}Z\.tar\.gz$|^globals-\d{8}T\d{6}Z\.sql$')

def family(p):
 return 'evidence' if p.name.startswith('screener-evidence-') else p.name.split('-')[0]

def verified(p):
 try:
  r=json.loads(Path(str(p)+'.remote-verified.json').read_text())
  return r['name']==p.name and r['bytes']==p.stat().st_size and r['regions']==['us-east-2','ap-northeast-1'] and r.get('both_copies_confirmed') is True
 except (OSError,ValueError,KeyError,TypeError):return False

def prune(directory,max_bytes=8*1024**3,min_free=8*1024**3,now=None,free_bytes=None):
 directory=Path(directory);now=time.time() if now is None else now
 files=[p for p in directory.iterdir() if p.is_file() and not p.is_symlink()]
 total=sum(p.stat().st_size for p in files)
 def free():
  s=os.statvfs(directory);return s.f_bavail*s.f_frsize
 available=free() if free_bytes is None else free_bytes
 primary=[p for p in files if PATTERN.fullmatch(p.name)]
 protected=set()
 for kind,count in [('core',8),('alerts',8),('evidence',2),('config',2),('globals',2)]:
  protected.update(sorted((p for p in primary if family(p)==kind),key=lambda p:p.name,reverse=True)[:count])
 removed=[];bytes_removed=0
 # Incomplete orphan dumps are never restore points. Caller holds the backup lock.
 for p in files:
  if p.name.endswith('.tmp') and now-p.stat().st_mtime>3600 and (p.name.startswith(('core-','alerts-','screener-evidence-'))):
   n=p.stat().st_size;p.unlink();total-=n;bytes_removed+=n;removed.append(p.name)
 for p in sorted(primary,key=lambda p:p.name):
  if p in protected or not verified(p):continue
  age=now-p.stat().st_mtime
  if total<=max_bytes and available+bytes_removed>=min_free and age<=72*3600:continue
  for candidate in [p,Path(str(p)+'.sha256'),Path(str(p)+'.published'),Path(str(p)+'.remote-verified.json')]:
   if candidate.is_file() and not candidate.is_symlink():
    n=candidate.stat().st_size;candidate.unlink();total-=n;bytes_removed+=n
  removed.append(p.name)
 result={'checked_at':time.strftime('%Y-%m-%dT%H:%M:%SZ',time.gmtime(now)),'backup_bytes':total,'max_backup_bytes':max_bytes,'bytes_removed':bytes_removed,'removed_files':len(removed),'free_bytes':free() if free_bytes is None else available+bytes_removed,'minimum_free_bytes':min_free}
 result['healthy']=total<=max_bytes and result['free_bytes']>=min_free
 return result

if __name__=='__main__':
 p=argparse.ArgumentParser();p.add_argument('--directory',default='/srv/hyperdata/backups');p.add_argument('--max-bytes',type=int,default=8*1024**3);p.add_argument('--min-free',type=int,default=8*1024**3);p.add_argument('--state',default='/srv/hyperdata/backups/storage-health.json');args=p.parse_args()
 result=prune(args.directory,args.max_bytes,args.min_free)
 target=Path(args.state);tmp=target.with_suffix('.tmp');tmp.write_text(json.dumps(result)+'\n');tmp.chmod(0o600);tmp.replace(target)
 print(json.dumps(result))
 if not result['healthy']:raise SystemExit('Backup storage bound cannot be met without deleting protected or unverified copies; refusing new dump')

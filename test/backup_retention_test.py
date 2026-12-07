import importlib.util,json,tempfile,time,unittest
from pathlib import Path
from datetime import datetime,timedelta,timezone
spec=importlib.util.spec_from_file_location('retention',Path(__file__).resolve().parents[1]/'scripts/prune-hyperdata-backups.py');m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)
class Retention(unittest.TestCase):
 def setUp(self):self.tmp=tempfile.TemporaryDirectory();self.p=Path(self.tmp.name)
 def tearDown(self):self.tmp.cleanup()
 def make(self,i,verified=True):
  stamp=(datetime(2026,1,1,tzinfo=timezone.utc)+timedelta(minutes=15*i)).strftime('%Y%m%dT%H%M%SZ')
  p=self.p/('core-'+stamp+'.dump');p.write_bytes(b'x'*1024)
  if verified:Path(str(p)+'.remote-verified.json').write_text(json.dumps({'name':p.name,'bytes':1024,'regions':['us-east-2','ap-northeast-1'],'both_copies_confirmed':True}))
  return p
 def run_prune(self,**kw):return m.prune(self.p,now=time.time(),free_bytes=10**12,min_free=0,**kw)
 def test_byte_bound_and_latest_restore_points(self):
  files=[self.make(i) for i in range(12)];r=self.run_prune(max_bytes=11000)
  self.assertTrue(r['healthy']);self.assertLessEqual(r['backup_bytes'],11000);self.assertGreater(r['bytes_removed'],0)
  self.assertTrue(all(p.exists() for p in files[-8:]));self.assertFalse(files[0].exists())
 def test_unverified_copies_never_deleted(self):
  files=[self.make(i,False) for i in range(12)];r=self.run_prune(max_bytes=100)
  self.assertFalse(r['healthy']);self.assertTrue(all(p.exists() for p in files))
 def test_latest_points_are_preserved_even_when_budget_cannot_be_met(self):
  files=[self.make(i) for i in range(8)];r=self.run_prune(max_bytes=1)
  self.assertFalse(r['healthy']);self.assertEqual(r['removed_files'],0);self.assertTrue(all(p.exists() for p in files))
 def test_bad_replica_receipt_not_trusted(self):
  p=self.make(0);receipt=Path(str(p)+'.remote-verified.json');d=json.loads(receipt.read_text())
  for key,value in [('bytes',1),('name','other.dump'),('regions',['us-east-2']),('both_copies_confirmed',False)]:
   invalid={**d,key:value};receipt.write_text(json.dumps(invalid));self.assertFalse(m.verified(p))
 def test_disk_reserve_prunes_before_dump_even_below_byte_budget(self):
  files=[self.make(i) for i in range(12)];r=m.prune(self.p,max_bytes=10**9,min_free=2000,free_bytes=0)
  self.assertTrue(r['healthy']);self.assertGreaterEqual(r['free_bytes'],2000);self.assertTrue(all(p.exists() for p in files[-8:]))
 def test_stale_orphan_removed_but_active_temp_preserved(self):
  old=self.p/'core-20260101T000000Z.dump.tmp';old.write_bytes(b'partial');new=self.p/'core-20260102T000000Z.dump.tmp';new.write_bytes(b'active')
  import os
  os.utime(old,(time.time()-7200,time.time()-7200));self.run_prune(max_bytes=10**9)
  self.assertFalse(old.exists());self.assertTrue(new.exists())
 def test_non_backup_and_symlink_never_removed(self):
  other=self.p/'important.data';other.write_bytes(b'preserve');link=self.p/'core-20260101T000000Z.dump';link.symlink_to(other)
  r=self.run_prune(max_bytes=0);self.assertFalse(r['healthy']);self.assertTrue(link.is_symlink());self.assertEqual(other.read_bytes(),b'preserve')
 def test_age_pruning_does_not_round_up_to_four_days(self):
  import os
  files=[self.make(i) for i in range(10)]
  for p in files:os.utime(p,(time.time()-73*3600,time.time()-73*3600))
  self.run_prune(max_bytes=10**9);self.assertFalse(files[0].exists());self.assertTrue(all(p.exists() for p in files[-8:]))
if __name__=='__main__':unittest.main()

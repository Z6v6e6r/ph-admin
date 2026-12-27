"""Build the two isolated service overlays offline from pinned launcher templates.

Inputs contain only launcher source and units. Do not copy provider data, configuration
or journals. The output is a private delivery artifact, never a Git input.
"""
import argparse
import hashlib
import json
import os
import re
import shutil
from pathlib import Path


def sha(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def assemble(before, stage, role):
    mirror=role=='mirror'
    assert role in ('review','mirror')
    script='start-mirror.py' if mirror else 'start.py'
    unit='phab-zavidovo-mirror.service' if mirror else 'phab-schedule-review.service'
    root='/opt/phab-zavidovo-mirror-ae182174' if mirror else '/opt/phab-schedule-023bba27-lunda-read'
    deployed='/opt/phab-zavidovo-'+role+'-recovery-1227'
    if mirror: deployed+='-r2'
    expected='c01b9ffcfa6e064935541c0285717be50e60baf6d3fe686360aa5c3fc4381bca' if mirror else 'b5a7cab2e70ef2854103c5152bff16dc6e900926e09b8a3ab3ae8af8f74df4aa'
    assert sha(before/script)==('d84bc1a937e20087c2536ebeb601fcd45b6db1c652e67166f377759f5588771a' if mirror else 'f9161ae1345701e7cee029d7596c274fc613bd186d7ef26676f0f1d24cbf1802')
    assert sha(before/unit)==('0237c5bd4bd73b1d267c983f544f48240714159d2652c7180e733582a6e10595' if mirror else 'cb03d38f078ae2904d146be8310b5c5f79c829215dace364d54c723483de31f9')
    guard=Path(__file__).with_name('source_guard.py').read_text()
    s=(before/script).read_text()
    s=guard+'\nrequire(__debug__)\n'+s[:s.index("    assert (proc/'cwd')")]+f"""    verify_package(base,'{expected}')
    verified=source_identity(proc)
    def digest(p):return hashlib.sha256(p.read_bytes()).hexdigest()
    assert digest(base/'node')=="""+s.split("digest(base/'node')==")[1]
    s=s.replace('    os.setgroups([])',"    require(source_identity(proc)==verified)\n    os.setgroups([])")
    assert s.count('source_identity(proc)')==3
    u=(before/unit).read_text().replace('PartOf=phab-api-cup206.service\n','').replace('Requisite=phab-api-cup206.service\n','').replace(root+'/'+script,deployed+'/'+script)
    assert 'After=network-online.target phab-api-cup206.service' in u and deployed in u
    if mirror:
        shutil.copyfile('dist/scheduling/zavidovo-mirror.js',stage/'zavidovo-mirror.js')
        boot=(before/'mirror.cjs').read_text()
        assert sha(before/'mirror.cjs')=='5425f537d46f894299d07b252f983e27bd0ac8939dd6a4e1b509f9f8c5fe086f'
        boot=boot.replace("  const M=req('./dist/scheduling/zavidovo-mirror.js');","""  const M=req('./dist/scheduling/zavidovo-mirror.js');
  assert.equal(conf.window,'ROLLING_14_MSK');
  const currentDays=()=>M.mirrorDays(Date.now());""")
        boot=boot.replace("conf.days.includes(date)","currentDays().includes(date)&&(!op.previous||op.previous.date===date)")
        boot=boot.replace('M.runZavidovoMirrorFeed(worker,conf.days,','M.runZavidovoMirrorFeed(worker,currentDays(),')
        boot=boot.replace('pollMs:5000,','rolling14:true,pollMs:5000,')
        boot=boot.replace('days:conf.days.length','days:currentDays().length')
        boot=boot.replace('if(++unavailable>=3) stopAfter(1)','if(++unavailable>=3) stopAfter(worker.pendingDate()?1:75)')
        boot=boot.replace('if(willStop) stopAfter(1);','if(willStop) stopAfter(worker.pendingDate()?1:75);')
        boot=boot.replace('onCursor:(next)=>{ fs.writeFileSync(cursorPath,next+\'\\n\'); }',"""onCursor:(next)=>{
      const tmp=cursorPath+'.'+require('node:crypto').randomUUID();
      fs.writeFileSync(tmp,next+'\\n',{flag:'wx',mode:0o600,flush:true});
      fs.renameSync(tmp,cursorPath);
    }""")
        assert 'renameSync' in boot and 'currentDays().includes' in boot and 'rolling14:true' in boot
        boot=boot.replace("    out('state',{date,state});","""    out('state',{date,state});
    if(['REVIEW','CONFLICT','UNKNOWN','BUSY','ACTIVE_GAP'].includes(state))
      console.error((state==='ACTIVE_GAP'?'<4>':'<2>')+'ZAVIDOVO_MIRROR '+date+' '+state);""")
        boot=boot.replace("  assert(Array.isArray(conf.days)&&conf.days.length>0&&conf.days.length<=14);","")
        assert 'conf.days' not in boot
        (stage/'mirror.cjs').write_text(boot)
        s=s.replace("    env={}","""    release=trusted(Path('"""+deployed+"""'),True)
    require(checksum(release/'mirror.cjs')=='"""+sha(stage/'mirror.cjs')+"""')
    runtime=trusted(release/'runtime', True)
    require((runtime/'node_modules').resolve(strict=True)==(base/'runtime/node_modules').resolve(strict=True))
    for name,value in json.loads((base/'standalone.json').read_bytes()).items():
        if name=='dist/scheduling/zavidovo-mirror.js':
            value='"""+sha(stage/'zavidovo-mirror.js')+"""'
        path=runtime/name
        require(path.resolve(strict=True)==path and checksum(path)==value)
        for parent in path.parents: trusted(parent,True)
    env={}""")
        s=s.replace("    payload={'mode':","    payload={'window':conf['window'],'mode':")
        s=s.replace("os.chdir(base/'runtime')","os.chdir(runtime)").replace("str(base/'boot.cjs')","str(release/'mirror.cjs')")
        s=s.replace("    assert sys.argv[1:] in ([],['--prepare'])","    assert len(sys.argv)==1")
        u=u.replace('Restart=no','Restart=no\nRestartForceExitStatus=75\nRestartSec=90')

        s=re.sub(r' ADMIN_AUTH_[A-Z_]+','',s).replace(" and env.get('ADMIN_AUTH_SECRET')","")
        assert 'ADMIN_AUTH_' not in s and "env.get('MONGODB_URI')" in s
        policy={'window':'ROLLING_14_MSK','file':'/var/lib/phab-zavidovo-mirror/zavidovo-mirror.sqlite',
          'allow':{'targets':['VIVA','LUNDA'],'actions':['BLOCK','MOVE','REMOVE']}}
        (stage/'window.json').write_text(json.dumps(policy,sort_keys=True)+'\n')
        s=s[:s.index('    mc=Path(')]+f"""    mc=release/'window.json'
    require(checksum(mc)=='{sha(stage/'window.json')}')
    conf=json.loads(mc.read_text())
    require(conf=={policy!r})
    allow=conf['allow']
"""+s[s.index('    l = json.loads'):]
        s=s.replace(",'days':conf['days']","")
        assert "conf['days']" not in s
    compile(s,script,'exec')
    (stage/script).write_text(s)
    (stage/unit).write_text(u)


if __name__ == '__main__':
    if not __debug__:
        raise SystemExit('Validation requires Python assertions')
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('before', type=Path)
    parser.add_argument('stage', type=Path)
    args = parser.parse_args()
    os.umask(0o077)
    args.stage.mkdir(mode=0o700)
    for service in ('review', 'mirror'):
        assemble(args.before, args.stage, service)

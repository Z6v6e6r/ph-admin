"""Offline composition from three frozen station hosts and one verified CUP runtime manifest."""
import argparse
import hashlib
import json
import re
from pathlib import Path

# Digests of the previous *code*, not of configuration, keys or provider data.
PINS = {
    'piter': ('8e731f5', '4f92f292fc5c7e6237506b9a7d93a0baa3aa6af7644bc7c97b1e1cb18ab71234',
              'c7c59d24c175cdcecaaac4ace403cd7e54d8c8733d9c1e58221ce9c78a457a73',
              '877572e5b764ba7acf1a5b2941e00a640b45cde529ceae1c6137cf4fcffa85c8'),
    'lyubertsy': ('5fa93a3-r3', '709692a07fa7daa56590905984ffa72b92d0ae8473d757c45787a8e0f12dd298',
                  'd1686f87862a6f5f4de88bcac94d41d327a528d0747ab5c7a0a90228136ba896',
                  '9d636232bc06eae0d515d732b2d356b674c1cd266bed03794ae5436b83ad1a5d'),
    'zavidovo': ('priority-shadow-192', '233e9c027c4d50b597c862e8b2ec00b1488d145c2882dd614ab6ab3296bc574d',
                 'b42f946b57fdb923b1b94c68b51533a1cf08112b77bcf6c14f9df111344ba53f',
                 'a356a4d9c6e1436dadc02f7544ba8baa9144cabc943b50c758a4542c23557dd2'),
}


def digest(raw):
    return hashlib.sha256(raw).hexdigest()


def once(text, old, new):
    if text.count(old) != 1:
        raise ValueError('unexpected host')
    return text.replace(old, new)


def dedicated(host, station, commit):
    name = station.capitalize()
    old, = re.findall(r"const sha='([0-9a-f]{40})';", host)
    host = once(host, old, commit)
    host = once(host, "['MIRROR_DAY',", "['MIRROR_PAUSE','MIRROR_HELD','MIRROR_DAY',")
    host = once(host, "['MIRROR_PAUSE',", "['LUNDA_ERROR','MIRROR_ACTIVE_MOVE','MIRROR_GRID','MIRROR_OCCUPANCY','MIRROR_PAUSE',")
    host = once(host, "    line(tag,clean);", """    if(tag==='MIRROR_ACTIVE_MOVE') {
      if(typeof d.previousDate==='string' && /^\\d{4}-\\d\\d-\\d\\d$/.test(d.previousDate))
        clean.previousDate=d.previousDate;
      if(Number.isSafeInteger(d.ageMs) && d.ageMs>=0 && d.ageMs<30000)clean.ageMs=d.ageMs;
      for(const field of ['fromCourt','toCourt','fromStart','fromEnd','start','end','remainingStart','remainingEnd'])
        if(Number.isSafeInteger(d[field]) && d[field]>=0 && d[field]<=1440)clean[field]=d[field];
    }
    if(tag==='MIRROR_OCCUPANCY') {
      const {courts,vivaOnly,lundaOnly,both}=d;
      if(clean.date && [courts,vivaOnly,lundaOnly,both].every(v=>Number.isSafeInteger(v) && v>=0 && v<=14400))
        line(tag,{date:clean.date,courts,vivaOnly,lundaOnly,both});
      return;
    }
    if(tag==='MIRROR_GRID') {
      const slots=d.conflicts;
      if(clean.date && Array.isArray(slots) && slots.length<=1000 && slots.every(row=>
        Array.isArray(row) && row.length===3 && row.every(Number.isSafeInteger) &&
        row[0]>=1 && row[0]<=10 && row[1]>=0 && row[1]<row[2] && row[2]<=1440))
        line(tag,{date:clean.date,conflicts:slots});
      return;
    }
    line(tag,clean);
    if(tag==='MIRROR_PAUSE' && Number.isSafeInteger(d.retryMs) && d.retryMs>0) last=Date.now();""")
    host = once(host, "['state','direction'", "['count','transient','state','direction'")
    host = once(host, ' && d.attempt<12 &&', ' &&')
    host = once(host, ",'UNAVAILABLE'].includes(d.state)",
                ",'UNAVAILABLE','ACTIVE_GAP','CONFLICT','REVIEW','UNKNOWN'].includes(d.state)")
    host = once(host, 'row.user_version===2 && /^v2:', '[2,3].includes(row.user_version) && '
                'row.binding.startsWith("v"+row.user_version+":") && /^v[23]:')
    host = once(host, 'replace(/^v2:/', 'replace(/^v[23]:/')
    if station == 'lyubertsy':
        host = once(host, "['LUNDA_ERROR',", "['LUNDA_DAY_READ','LUNDA_ERROR',")
    if station == 'piter':
        host = once(host, "['SYNCED','OBSERVED'].includes(initial.phase)",
                    "['SYNCED','OBSERVED','ACK','SENT'].includes(initial.phase)")
    host = once(host, '  permission=op;return true;',
                '  permission=op.journalOnly===true?undefined:op;return true;')
    host = once(host, 'const {eligible,matchesBreak,breakMarker}', 'const {eligible,eligibleClosure,runningBreakChange,matchesBreak,breakMarker}')
    host = once(host, '  for(const s of [op.previous,op.desired].filter(Boolean)){', """  const technical=op.technical===true;
  if(technical && (op.target!=='LUNDA'||which!=='run'))return false;
  if(op.runningBreak===true)return technical && !!op.previous &&
    runningBreakChange(op.previous,op.desired,at,station);
  const valid=technical?eligibleClosure:eligible;
  for(const s of [op.previous,op.desired].filter(Boolean)){""")
    host = once(host, '||!eligible(s,midnight,station)', '||!valid(s,midnight,station)')
    host = once(host, '    if(start<=at && !(', '    if(technical && start<=at)return false;\n    if(start<=at && !(')
    invalid = "  assert(!policy('run',{target:'OTHER',action:'BLOCK',desired:d},at));"
    host = once(host, invalid, invalid + """
  for(const durationMinutes of [30,540]){
    const op={target:'LUNDA',action:'BLOCK',technical:true,desired:{...d,durationMinutes}};
    assert(policy('run',op,at));
    assert(!policy('run',{...op,technical:false},at));
    assert(!policy('run',{...op,target:'VIVA'},at));
    assert(!policy('run',{...op,desired:{...d,durationMinutes:45}},at));
    assert(!policy('canary',op,at));
    assert(!policy('run',op,Date.parse(date+'T10:00:00+03:00')));
  }
  {
    const current=Date.parse(date+'T07:15:00+03:00');
    const previous={...d,startMinute:420,durationMinutes:1020};
    const desired={...d,startMinute:1410,durationMinutes:30};
    const op={target:'LUNDA',action:'MOVE',technical:true,runningBreak:true,previous,desired};
    assert(policy('run',op,current));
    assert(policy('run',{...op,action:'REMOVE',desired:undefined},current));
    assert(!policy('canary',op,current));
    for(const override of [{target:'VIVA'},{technical:false},{runningBreak:false},
        {action:'BLOCK',previous:undefined},{action:'REMOVE'},{previous:desired},
        {desired:{...desired,date:mirrorDays(current)[1]}},{desired:{...desired,startMinute:1411}},
        {desired:{...desired,courtId:'court-11'}}])
      assert(!policy('run',{...op,...override},current));
  }""")
    return once(host, 'start'+name+'Mirror(authorize)', 'start'+name+'Mirror(authorize,true,true,true)')


def zavidovo(host):
    host = once(host, '  const authorize=(op)=>{', """  const {eligibleClosure,runningBreakChange}=req('./dist/scheduling/viva-break-command.js');
  const authorize=(op)=>{
    if(op.runningBreak===true){
      if(op.technical!==true || op.target!=='LUNDA' || !op.previous ||
          op.action!==(op.desired?'MOVE':'REMOVE') || !runningBreakChange(op.previous,op.desired,Date.now(),'Zavidovo'))return false;
    }else if(op.technical===true && (op.target!=='LUNDA'||![op.previous,op.desired].filter(Boolean)
        .every(s=>eligibleClosure(s,Date.now(),'Zavidovo'))))return false;""")
    host = once(host, 'rollingDateMoves:true', 'rollingDateMoves:true,isolateErrors:true,mirrorClosures:true,runningBreaks:true')
    host = once(host, '  let unavailable=0;\n', '')
    host = once(host, "    if(state==='UNAVAILABLE'){ if(++unavailable>=3) stopAfter(worker.pendingDate()?1:75); } else unavailable=0;\n", '')
    host = once(host, "    if(['REVIEW','CONFLICT','UNKNOWN','BUSY'].includes(state)) stopAfter(1);\n", '')
    return once(host, 'rolling14:true,', 'rolling14:true,onHalt:()=>stopAfter(1),')


REQUIRED = {'package.json', 'package-lock.json', 'node_modules/@nestjs/common/package.json',
            'dist/integrations/viva/viva-admin.service.js', 'dist/integrations/viva/zavidovo-schedule.js',
            'dist/integrations/viva/mirror-stations.js'} | {
    'dist/scheduling/' + name + '.js' for name in ('piter-mirror', 'lyubertsy-mirror', 'zavidovo-mirror',
                                                  'scheduling.store', 'lunda', 'mirror-journal', 'viva-break-command')}


def validate_files(files):
    seen = set()
    for item in files:
        name = item['path']
        path = Path(name)
        if (path.is_absolute() or str(path) != name or '..' in path.parts or not path.parts
                or path.parts[0] not in ('dist', 'node_modules', 'client-sdk', 'package.json', 'package-lock.json')
                or name in seen or not re.fullmatch('[a-f0-9]{64}', item['sha256'])):
            raise ValueError('invalid inventory')
        seen.add(name)
    if not REQUIRED.issubset(seen):
        raise ValueError('incomplete inventory')


def compose(station, source, manifest, commit):
    meta = json.loads(manifest)
    if (not re.fullmatch('[a-f0-9]{40}', commit) or meta['sourceCommit'] != commit
            or meta['schema'] != 'PHAB_CUP_RUNTIME_RELEASE_V1' or meta['repository'] != 'Z6v6e6r/ph-admin'
            or meta['configurationIncluded'] is not False or meta['databaseChanges'] is not False
            or meta['nodeVersion'] != 'v22.13.1'):
        raise ValueError('unexpected runtime')
    validate_files(meta['files'])
    identifier, *pins = PINS[station]
    z = station == 'zavidovo'
    script, entry = ('start-mirror.py', 'mirror.cjs') if z else ('start.py', 'host.cjs')
    unit = 'phab-' + station + '-mirror.service'
    raw = [(source / name).read_bytes() for name in (script, entry, unit)]
    if [digest(data) for data in raw] != pins:
        raise ValueError('unexpected prior release')
    launcher, host, service = (data.decode() for data in raw)
    host = zavidovo(host) if z else dedicated(host, station, commit)
    root = '/opt/phab-mirrors-' + commit[:12]
    filename = station + '.cjs'
    # Keep every old check, including source identity, gate, locked state directory
    # and irreversible privilege drop. Only the final executable payload changes.
    guard = f"""
    require(sys.argv[1:] == {[] if z else ['run']!r})
    fleet=trusted(Path('{root}'),True)
    require(fleet.resolve(strict=True)==fleet)
    runtime=trusted(fleet/'runtime', True)
    manifest=trusted(fleet/'runtime-manifest.json')
    require(checksum(manifest)=='{digest(manifest)}')
    entries={{item['path']:item['sha256'] for item in json.loads(manifest.read_bytes())['files']}}
    expected=set(entries) | {{'piter.cjs','lyubertsy.cjs','zavidovo.cjs'}}
    def inventory(directory):
        for path in directory.iterdir():
            if path.is_dir():
                inventory(trusted(path, True))
            else:
                name=str(path.relative_to(runtime))
                require(name in expected and trusted(path).stat().st_nlink==1)
                expected.remove(name)
                if name in entries:
                    require(checksum(path)==entries[name])
    inventory(runtime)
    require(not expected)
    require(checksum(runtime/'{filename}')=='{digest(host.encode())}')
    os.chdir(runtime)"""
    launcher = once(launcher, '    os.chdir(runtime)', guard)
    launcher = once(launcher, "str(release/'mirror.cjs')" if z else "str(runtime/'host.cjs')",
                    "str(runtime/'" + filename + "')")
    compile(launcher, script, 'exec')
    service = once(service, '/opt/phab-' + station + '-mirror-' + identifier + '/' + script,
                   root + '/' + station + '.py')
    service = re.sub(r'^Description=.*$', 'Description=PadlHub ' + station + ' Viva and Lunda ' + commit[:12],
                     service, flags=re.MULTILINE)
    return {station+'.py': launcher, 'runtime/'+filename: host, unit: service}


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('commit')
    parser.add_argument('manifest', type=Path)
    for station in PINS:
        parser.add_argument(station, type=Path)
    parser.add_argument('output', type=Path)
    args = parser.parse_args()
    args.output.mkdir(mode=0o700)
    (args.output / 'runtime').mkdir()
    for station in PINS:
        for relative, content in compose(station, getattr(args, station), args.manifest.read_bytes(), args.commit).items():
            (args.output / relative).write_text(content)
            print(digest(content.encode()), relative)

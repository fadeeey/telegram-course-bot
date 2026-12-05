import { readFileSync } from 'node:fs';
import { buildNavigationSnapshot } from '../../src/architecture/navigation-snapshot.mjs';

const [command='check',...args]=process.argv.slice(2);
const strict=args.includes('--strict');
if(command==='export') console.log(JSON.stringify(buildNavigationSnapshot(),null,2));
else if(command==='check') {
  const snapshot=buildNavigationSnapshot();
  const {completeness}=snapshot;
  console.log(JSON.stringify({ok:!strict||completeness.unresolved.length===0,scope:'Статическое извлечение; unknown требует ручной проверки. Покрытие не доказывает достижимость.',...completeness},null,2));
  if(strict&&completeness.unresolved.length)process.exitCode=1;
} else if(command==='diff') {
  const paths=args.filter(x=>x!=='--strict');if(paths.length!==2){console.error('diff OLD.json NEW.json');process.exitCode=2;} else {
    const [a,b]=paths.map(path=>JSON.parse(readFileSync(path,'utf8')));
    const changed=['messages','actions','outcomes','inbound','effects'].map(key=>{
      const old=new Map((a[key]??[]).map(x=>[x.id,JSON.stringify(x)])), next=new Map((b[key]??[]).map(x=>[x.id,JSON.stringify(x)]));
      return {kind:key,added:[...next.keys()].filter(id=>!old.has(id)),removed:[...old.keys()].filter(id=>!next.has(id)),changed:[...next.keys()].filter(id=>old.has(id)&&old.get(id)!==next.get(id))};
    });console.log(JSON.stringify({changed},null,2));
  }
} else {console.error('Команды: check [--strict], export, diff OLD.json NEW.json');process.exitCode=2;}

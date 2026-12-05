import {readFileSync,writeFileSync,mkdirSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {buildVerifiedMenus,sourceHashes,validate} from './generate.mjs';
const root=resolve(fileURLToPath(new URL('../..',import.meta.url))),path=join(root,'spec/generated/verified-menus.json');
const command=process.argv[2]??'check';
if(command==='regen'){const snapshot=await buildVerifiedMenus();const errors=validate(snapshot);if(errors.length)throw new Error(errors.join(','));mkdirSync(join(root,'spec/generated'),{recursive:true});writeFileSync(path,JSON.stringify(snapshot,null,2)+'\n');console.log(JSON.stringify({menus:snapshot.menus.length,edges:snapshot.edges.length,coverage:snapshot.coverage.observed,unsupported:snapshot.coverage.unsupported}));}
else if(command==='check'){const snapshot=JSON.parse(readFileSync(path,'utf8'));const errors=validate(snapshot);if(JSON.stringify(snapshot.sourceHashes)!==JSON.stringify(sourceHashes()))errors.push('stale_source_hashes');console.log(JSON.stringify({ok:!errors.length,errors,menus:snapshot.menus.length,edges:snapshot.edges.length}));if(errors.length)process.exitCode=1;}
else {console.error('Команды: regen, check');process.exitCode=2;}

#!/usr/bin/env node
import {readFile, writeFile} from 'node:fs/promises';
import {snapshot, check, context, diff, mermaid, stable} from './model.mjs';
const [command='check', ...args]=process.argv.slice(2);
try {
  let result;
  if(command==='check') { result=check(); if(!result.ok) process.exitCode=1; }
  else if(command==='export') { const format=args.includes('--mermaid')?'mermaid':'json'; result=format==='mermaid'?mermaid():await snapshot(); const i=args.indexOf('--out'); if(i>=0) {if(!args[i+1]) throw Error('Укажите файл после --out'); await writeFile(args[i+1],typeof result==='string'?result:stable(result)); result={written:args[i+1],format};} }
  else if(command==='context') { if(!args[0]) throw Error('Укажите ID или текст'); result=context(args[0]); }
  else if(command==='diff') {if(args.length!==2) throw Error('Укажите два файла снимков'); result=diff(JSON.parse(await readFile(args[0],'utf8')),JSON.parse(await readFile(args[1],'utf8')));}
  else throw Error('Команды: check, export [--mermaid] [--out файл], context ID, diff старый.json новый.json');
  process.stdout.write(typeof result==='string'?result:stable(result));
} catch(error) {console.error(error.message);process.exitCode=1;}

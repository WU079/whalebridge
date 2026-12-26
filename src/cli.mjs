#!/usr/bin/env node
import os from 'node:os';
import path from 'node:path';
import {parseArgs} from 'node:util';

const {values}=parseArgs({options:{
  port:{type:'string'},'data-dir':{type:'string'},help:{type:'boolean',short:'h'}
}});
if(values.help){
  console.log('dsh-whalebridge [--port 8790] [--data-dir ~/.whalebridge]');
}else{
  const port=values.port??process.env.WHALE_PORT??'8790';
  if(!/^\d+$/.test(port)||Number(port)<1||Number(port)>65535)throw Error('Invalid port');
  process.env.WHALE_PORT=port;
  process.env.WHALE_DATA_DIR=path.resolve(values['data-dir']||process.env.WHALE_DATA_DIR||path.join(os.homedir(),'.whalebridge'));
  await import('./server.mjs');
}

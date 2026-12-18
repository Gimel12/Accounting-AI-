// Loaded only in the isolated agents.test.js child. No external DNS or TLS.
import dns from 'node:dns/promises';
import https from 'node:https';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';

dns.lookup = async host => {
  if (!['mcp.exa.ai.', 'reference.example.'].includes(host)) throw Error('Unexpected address');
  return [{address:'93.184.216.34',family:4}];
};
https.request = (url,options,callback)=>{
  const req=new EventEmitter();
  req.end=body=>{
    let text, type;
    if (url.hostname==='mcp.exa.ai' && options.method==='POST') {
      const {id,method}=JSON.parse(body);
      if (!['tools/list','tools/call'].includes(method)) throw Error('Unexpected RPC');
      const result=method==='tools/list' ?
        {tools:[{name:'web_search_exa',description:'Look up a public reference.',inputSchema:{type:'object',properties:{query:{type:'string'},objective:{type:'string'},numResults:{type:'integer'}}}}]} :
        {content:[{type:'text',text:'Title: Example guidance\nURL: https://reference.example/guide'}]};
      text=JSON.stringify({jsonrpc:'2.0',id,result});
      type='application/json';
    } else if (url.href==='https://reference.example/guide' && options.method==='GET') {
      text='Example public reference. The sample color is violet.';
      type='text/plain';
    } else throw Error('Unexpected request');
    callback(Object.assign(Readable.from([Buffer.from(text)]),{statusCode:200,headers:{'content-type':type}}));
  };
  return req;
};

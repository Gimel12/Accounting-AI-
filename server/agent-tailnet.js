// Operator-provisioned Hermes profile on an existing private network.
// No DNS, raw TCP fallback, arbitrary paths or user-supplied destinations.
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { Duplex } from 'node:stream';
import http from 'node:http';
import { isIPv4 } from 'node:net';

const tailscale='/Applications/Tailscale.app/Contents/MacOS/Tailscale';
const execute=promisify(execFile);
const port='8642';
const invalid=()=>Object.assign(new Error('Check the private Hermes device and profile.'),{status:409});
export function privatePath(peer,path,method) {
  if (!peer || typeof peer.address!=='string' || !isIPv4(peer.address) ||
      !/^100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(peer.address) ||
      typeof peer.profile!=='string' || !/^[a-z0-9][a-z0-9_-]{0,62}$/.test(peer.profile) ||
      ['default','hermes'].includes(peer.profile)) throw invalid();
  const allowed=method==='GET' ? /^(?:capabilities|models|runs\/[\w-]{1,160})$/ :
    method==='POST' ? /^runs(?:\/[\w-]{1,160}\/stop)?$/ : null;
  if (typeof path!=='string' || !allowed?.test(path)) throw invalid();
  return '/p/'+peer.profile+'/v1/'+path;
}

export async function identifyPeer(address,profile) {
  privatePath({address,profile},'capabilities','GET');
  const {stdout}=await execute(tailscale,['whois','--json',address],{timeout:4000,maxBuffer:1024*1024});
  const {Node:device}=JSON.parse(stdout);
  if (!device?.Addresses?.includes(address+'/32') || typeof device.StableID!=='string' || !device.StableID) throw invalid();
  return {address,profile,identity:device.StableID};
}

export async function privateRequest(peer,path,{method,headers,body,timeoutMs,maxBytes,signal}) {
  const target=privatePath(peer,path,method);
  const stop=AbortSignal.any([signal,AbortSignal.timeout(timeoutMs)].filter(Boolean));
  stop.throwIfAborted();
  // Reject a reused address before writing a credential, even if the IP is unchanged.
  const current=await identifyPeer(peer.address,peer.profile);
  if (current.identity!==peer.identity) throw invalid();
  stop.throwIfAborted();
  return new Promise((resolve,reject)=>{
    let child;
    const cleanup=()=>{ if (child && child.exitCode===null && !child.killed) child.kill(); };
    const fail=()=>{cleanup();reject(invalid());};
    const req=http.request({host:peer.address,port,path:target,method,signal:stop,
      headers:{...headers,Connection:'close',...(body?{'Content-Length':Buffer.byteLength(body)}:{})},
      createConnection() {
        child=spawn(tailscale,['nc',peer.address,port],{stdio:['pipe','pipe','ignore']});
        const socket=Duplex.from({readable:child.stdout,writable:child.stdin});
        child.on('error',()=>socket.destroy(invalid()));
        socket.on('error',fail);
        socket.on('close',cleanup);
        return socket;
      }
    },res=>{
      const parts=[];
      let size=0;
      res.on('error',fail);
      res.on('aborted',fail);
      res.on('data',chunk=>{
        size+=chunk.length;
        if (size>maxBytes) {res.destroy();fail();return;}
        parts.push(chunk);
      });
      res.on('end',()=>{
        resolve({status:res.statusCode,text:Buffer.concat(parts).toString('utf8')});
        cleanup();
      });
    });
    req.on('error',fail);
    req.on('upgrade',(_,socket)=>{socket.destroy();fail();});
    req.end(body);
  });
}

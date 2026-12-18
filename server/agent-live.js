// The stream is a read-only view of a running task. A reconnect neither starts
// work nor replays a tool call. Final answers still come from the saved turn.
const MAX_TEXT = 48000;
const MAX_VIEWERS = 6;

export function attachLiveReply(job, recheck, count) {
  let text = '', checked = 0;
  job.viewers = 0;
  job.reset = () => { text = ''; };
  job.onDelta = chunk => {
    if (!chunk || typeof chunk!=='string') return;
    if (Date.now() - checked > 250) {
      recheck();
      checked = Date.now();
    }
    if (text.length<MAX_TEXT) text += chunk.slice(0,MAX_TEXT-text.length);
  };
  job.snapshot = () => {
    recheck();
    // A partial reply delivered to a viewer counts once, even if they stop.
    if (text) count();
    return {text,label:job.label};
  };
  job.changed = (previous,label) => previous!==text || label!==job.label;
}

export function serveAgentStream({res,authorizeBusiness}, current, headers) {
  const job = current();
  if (job && job.viewers>=MAX_VIEWERS) {
    throw Object.assign(new Error('Too many open views for this task.'),{status:429});
  }
  res.writeHead(200, {...headers, 'Content-Type':'text/event-stream; charset=utf-8',
    'Cache-Control':'private, no-store, no-transform','X-Accel-Buffering':'no'});
  res.flushHeaders();
  const send = data => 'data: '+JSON.stringify(data)+'\n\n';
  const end = () => res.end(send({text:'',done:true}));
  if (!job) return end();
  job.viewers++;
  let last, pulse=0;
  // Snapshot at a bounded rate. Slow readers skip intermediate frames without
  // accumulating a queue of copies of the response.
  const update = () => {
    if (res.destroyed || res.writableEnded) return;
    if (current()!==job) return end();
    if (res.writableNeedDrain) return;
    const heartbeat = Date.now()-pulse > 12000;
    const changed = !last || job.changed(last.text,last.label);
    if (!changed && !heartbeat) return;
    try {
      authorizeBusiness();
      last=job.snapshot();
      if (changed) res.write(send(last));
      else res.write(': active\n\n');
      pulse=Date.now();
    } catch {
      // Session, grant or assignment changed. Never send a buffered fragment.
      end();
    }
  };
  const timer=setInterval(update,85);
  timer.unref();
  res.once('close',()=>{clearInterval(timer); job.viewers--;});
  update();
}

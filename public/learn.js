import { html, href, Icon, useRef, useState } from './lib.js';
import { lessons } from './learn/catalog.js';

const durationLabel = seconds => Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0');

function LessonPlayer({ lesson }) {
  const player = useRef(null);
  const [started, setStarted] = useState(false);
  const [failed, setFailed] = useState(false);
  const base = '/learn/' + lesson.id;
  const play = () => player.current?.play().catch(error => {
    if (error.name !== 'AbortError') setFailed(true);
  });
  return html`<div class="lesson-player">
    <video ref=${player} controls=${started || failed} playsinline preload="none" aria-label=${lesson.title} poster=${base+'.jpg'}
      onPlay=${()=>{setStarted(true);setFailed(false);}} onError=${()=>setFailed(true)}>
      <source src=${base+'.mp4?v='+lesson.videoVersion} type="video/mp4" onError=${()=>setFailed(true)} />
      <track kind="captions" srclang="en" label="English" src=${base+'.vtt?v='+lesson.captionVersion} />
    </video>
    ${!started && !failed && html`<button type="button" class="lesson-play" aria-label=${'Play '+lesson.title} onClick=${play}><span aria-hidden="true">▶</span>Play lesson</button>`}
    ${failed && html`<p role="status" class="lesson-play-error">Video unavailable. Open “Read the steps” below to follow the lesson.</p>`}
  </div>`;
}

export function Learn({ ctx, query }) {
  const section = useRef(null);
  const selected = Math.max(0, lessons.findIndex(item => item.id === query?.get('lesson')));
  const lessonLink = id => ctx.bid ? href(ctx.bid, 'learn', {lesson:id}) : '#/learn?lesson=' + id;
  const showPlayer = () => {
    if (section.current && section.current.getBoundingClientRect().top < 24) {
      section.current.scrollIntoView({block:'start'});
    }
  };
  const lesson = lessons[selected];
  const icons = { start:'home', upload:'upload', ask:'sparkle', agents:'agents' };
  const canUseAgents = ctx.bid && ctx.can('use_agents');
  return html`<div class="page learn-page">
    <div class="page-head"><div><h2>Learn the workspace</h2><p class="muted">Short video guides for working with your books.</p></div></div>
    <div class="learn-layout">
      <section ref=${section} class="learn-feature" aria-labelledby="lesson-title">
        <${LessonPlayer} key=${lesson.id} lesson=${lesson} />
        <div class="learn-description">
          <p class="learn-eyebrow">Lesson ${selected+1} of ${lessons.length} <span aria-hidden="true">·</span> ${durationLabel(lesson.duration)}</p>
          <h3 id="lesson-title">${lesson.title}</h3><p>${lesson.description}</p>
          ${ctx.bid && lesson.id === 'start' && html`<a class="learn-action" href=${href(ctx.bid,'home')}>Open Overview <span aria-hidden="true">→</span></a>`}
          ${ctx.bid && lesson.id === 'upload' && ctx.can('upload_documents') && html`<a class="learn-action" href=${href(ctx.bid,'documents')}>Open Documents <span aria-hidden="true">→</span></a>`}
          ${lesson.id === 'agents' && canUseAgents && html`<a class="learn-action" href=${href(ctx.bid,'agents')}>Open Agents <span aria-hidden="true">→</span></a>`}
          ${lesson.id === 'ask' && ctx.bid && !ctx.accountant && (canUseAgents || ctx.user.ai?.model) && html`<a class="learn-action" href=${href(ctx.bid,canUseAgents?'agents':'client-ai')}>Open ${canUseAgents?'Agents':'Client AI'} <span aria-hidden="true">→</span></a>`}
          <details key=${lesson.id} class="lesson-transcript"><summary>Read the steps</summary><ol>${lesson.steps.map(step=>html`<li key=${step.title}><strong>${step.title}</strong><p>${step.narration}</p></li>`)}</ol></details>
          ${lesson.id === 'upload' && ctx?.bid && !ctx.can('upload_documents') && html`<p class="lesson-note">Ask your accountant for statement import access if you want to follow along.</p>`}
          ${lesson.id === 'ask' && (ctx.accountant || (!canUseAgents && !ctx.user?.ai?.model)) && html`<p class="lesson-note">${ctx?.accountant ? 'This video shows the client view. For your accountant chat, open the assistant bubble at the bottom right.' : 'Ask your accountant to enable Client AI for your login if you want to follow along.'}</p>`}
          ${lesson.id === 'agents' && html`<p class="lesson-note">${ctx.accountant ? 'This lesson shows the client view.' : 'Your accountant chooses which agents you can use and which tasks you can schedule.'}</p>`}
        </div>
      </section>
      <section class="learn-library" aria-labelledby="learn-library-title">
        <h3 id="learn-library-title">Video lessons</h3>
        <div class="lesson-choices">${lessons.map((item,i)=>html`<a href=${lessonLink(item.id)} key=${item.id}
          class=${'lesson-choice lesson-'+item.id} aria-current=${selected === i ? 'true' : undefined} onClick=${showPlayer}>
          <span class="lesson-symbol"><${Icon} name=${icons[item.id]} size=${20} /></span>
          <span class="lesson-choice-text"><span class="lesson-choice-title">${item.title}</span><small>Lesson ${i+1} <span aria-hidden="true">·</span> ${durationLabel(item.duration)}</small></span>
        </a>`)}</div>
      </section>
    </div>
  </div>`;
}

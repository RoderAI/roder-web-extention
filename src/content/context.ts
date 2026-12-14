import { documentToken } from './refs';

export function attachFile(message: {
  origin: string;
  token: string;
  selector: string;
  file: { name: string; type: string; data: string };
}) {
  if (message.token !== documentToken || message.origin !== location.origin)
    throw Error('The upload page changed. Choose the file again.');
  const inputs = document.querySelectorAll(message.selector);
  const input = inputs[0];
  if (inputs.length !== 1 || !(input instanceof HTMLInputElement) || input.type !== 'file' || input.disabled)
    throw Error('Select one enabled file input.');
  const file = message.file;
  const bytes = Uint8Array.from(atob(file.data), (c) => c.charCodeAt(0));
  const transfer = new DataTransfer();
  transfer.items.add(new File([bytes], file.name, { type: file.type }));
  input.files = transfer.files;
  input.dispatchEvent(new Event('input', { bubbles: true }));
  input.dispatchEvent(new Event('change', { bubbles: true }));
  return { attached: true, untrusted: true };
}

export function captions() {
  const video = document.querySelector('video');
  const track = Array.from(video?.textTracks ?? []).find(
    (t) => t.cues?.length && ['subtitles', 'captions'].includes(t.kind),
  );
  const cues: string[] = [];
  let used = 0;
  const add = (line: string) => {
    const part = line.trim().slice(0, Math.max(0, 16000 - used));
    if (part) cues.push(part);
    used += part.length + 1;
  };
  if (track?.cues) {
    for (const cue of Array.from(track.cues)) {
      if (used >= 16000) break;
      if (cue instanceof VTTCue) add('[' + Math.floor(cue.startTime) + 's] ' + cue.text);
    }
  } else if (location.hostname === 'youtube.com' || location.hostname.endsWith('.youtube.com')) {
    for (const segment of document.querySelectorAll<HTMLElement>(
      'ytd-transcript-segment-renderer, transcript-segment-view-model',
    )) {
      if (used >= 16000) break;
      add(segment.innerText.replace(/\s+/g, ' '));
    }
  }
  if (!cues.length) throw Error('Enable captions or open the video transcript on the page first.');
  return { cues, untrusted: true };
}

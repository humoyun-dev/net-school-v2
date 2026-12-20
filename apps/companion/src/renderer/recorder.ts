// Indikator ko‘ringach ekranni mustaqil WebM bo‘laklariga yozadi.
const MIME = 'video/webm;codecs=vp8';

window.netschoolRecorder.onStart(async (o) => {
  const bridge = window.netschoolRecorder;
  if (!MediaRecorder.isTypeSupported(MIME)) return bridge.failed('mime_unsupported');
  let stream: MediaStream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: {
        mandatory: {
          chromeMediaSource: 'desktop',
          chromeMediaSourceId: o.sourceId,
          maxFrameRate: o.fps,
          maxWidth: o.maxWidth,
          maxHeight: o.maxHeight,
        },
      },
    } as unknown as MediaStreamConstraints);
  } catch (err) {
    return bridge.failed(`gum_${(err as Error | null)?.name ?? 'error'}`);
  }
  const track = stream.getVideoTracks()[0];
  if (!track) return bridge.failed('no_track');
  track.onended = () => bridge.failed('track_ended');
  // Ekran matni: kodlovchi harakat silliqligidan ko'ra aniqlikni (o'tkir harflar) tanlasin.
  track.contentHint = 'detail';
  let stopping = false;
  let finish = () => {};
  let writes = Promise.resolve();
  bridge.onStop(() => {
    stopping = true;
    try {
      finish();
    } finally {
      for (const source of stream.getTracks()) source.stop();
    }
  });

  // Har bo'lak o'z MediaRecorder'i bilan: sarlavha va kalit kadr bo'lakning boshida, shuning uchun har biri alohida o'ynaydi.
  const record = () => {
    const recorder = new MediaRecorder(stream, { mimeType: MIME, videoBitsPerSecond: o.bitrateKbps * 1000 });
    const chunks: Blob[] = [];
    const startedAt = Date.now();
    const t0 = performance.now();
    recorder.ondataavailable = (e) => {
      if (e.data.size > 0) chunks.push(e.data);
    };
    recorder.onerror = () => bridge.failed('recorder_error');
    let durationMs = 0;
    finish = () => {
      if (recorder.state !== 'recording') return;
      durationMs = Math.max(1, Math.round(performance.now() - t0));
      recorder.stop();
    };
    recorder.onstop = () => {
      clearTimeout(timer);
      writes = writes
        .then(async () => {
          const bytes = await new Blob(chunks).arrayBuffer();
          if (durationMs && bytes.byteLength) bridge.segment({ startedAt, durationMs, bytes });
        })
        .catch(() => bridge.failed('segment_failed'));
      if (stopping) void writes.then(() => bridge.stopped());
      else if (track.readyState === 'live') record();
    };
    recorder.start();
    const timer = setTimeout(finish, o.segmentSeconds * 1000);
  };
  record();
  bridge.started();
});

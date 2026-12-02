import { useRef, useState } from 'react';
import { CheckCircle2, Film, Loader2, Server, X } from 'lucide-react';
import { renderMp4, type RenderReceipt } from '@/lib/backend';
import { canEncodeMp4, downloadBlob, encodeMp4, fileSlug } from '@/motion/encode';
import { compSize, type Comp } from '@/motion/model';
import { renderFrame, type RenderCache } from '@/motion/render';

const safeHref = (u: string | null) => {
  if (!u) return null;
  try {
    const p = new URL(u);
    return p.protocol === 'https:' || p.protocol === 'http:' ? p.href : null;
  } catch {
    return null;
  }
};

const LABELS: Record<string, string> = {
  width: 'Width',
  height: 'Height',
  fps: 'Frame rate',
  r_frame_rate: 'Frame rate',
  duration: 'Duration',
  codec: 'Video codec',
  codec_name: 'Video codec',
  audio_codec: 'Audio codec',
  bit_rate: 'Bitrate',
  bitrate: 'Bitrate',
  loudness_lufs: 'Loudness (LUFS)',
  lufs: 'Loudness (LUFS)',
  size: 'File size',
  pix_fmt: 'Pixel format',
  frames: 'Frames',
  nb_frames: 'Frames',
};

type Job = { state: 'rendering'; progress: number; stage?: string } | { state: 'done'; receipt: RenderReceipt } | { state: 'saved'; size: number } | { state: 'error'; message: string };

export default function Mp4Export({ comp, audio, backendUrl, onConnect }: { comp: Comp; audio: AudioBuffer | null; backendUrl: string; onConnect: () => void }) {
  const [job, setJob] = useState<Job | null>(null);
  const ctrl = useRef<AbortController | null>(null);
  const { W, H } = compSize(comp.aspect);

  const inBrowser = !backendUrl && canEncodeMp4();

  const start = async () => {
    if (!backendUrl && !inBrowser) {
      onConnect();
      return;
    }
    const ac = new AbortController();
    ctrl.current = ac;
    setJob({ state: 'rendering', progress: 0 });
    if (inBrowser) {
      try {
        const canvas = document.createElement('canvas');
        canvas.width = W;
        canvas.height = H;
        const ctx = canvas.getContext('2d')!;
        const cache: RenderCache = {};
        const blob = await encodeMp4({
          width: W,
          height: H,
          fps: comp.fps,
          duration: comp.duration,
          audio,
          signal: ac.signal,
          frame: async (t) => {
            renderFrame(ctx, comp, t, cache);
            return canvas;
          },
          onProgress: (progress, stage) => setJob({ state: 'rendering', progress, stage }),
        });
        downloadBlob(blob, `hina-${fileSlug(comp.title, 'motion')}.mp4`);
        setJob({ state: 'saved', size: blob.size });
      } catch (e) {
        if (ac.signal.aborted) setJob(null);
        else setJob({ state: 'error', message: (e as Error).message });
      }
      return;
    }
    try {
      const receipt = await renderMp4(backendUrl, { ...comp, width: W, height: H }, (progress, stage) => setJob({ state: 'rendering', progress, stage }), ac.signal);
      setJob({ state: 'done', receipt });
    } catch (e) {
      if (ac.signal.aborted) setJob(null);
      else setJob({ state: 'error', message: (e as Error).message });
    }
  };

  const href = job?.state === 'done' ? safeHref(job.receipt.url) : null;

  return (
    <>
      <button
        onClick={start}
        disabled={job?.state === 'rendering'}
        className={`ml-1 inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-md border px-2.5 py-1 text-xs transition-colors duration-[120ms] disabled:opacity-50 ${backendUrl || inBrowser ? 'border-accent/40 text-ink hover:bg-accent/10' : 'hairline text-faint hover:text-ink'}`}
        title={backendUrl ? `Frame-exact ${W}×${H} MP4 at ${comp.fps}fps on your HINA backend` : inBrowser ? `Frame-exact ${W}×${H} MP4 at ${comp.fps}fps, rendered in your browser` : 'This browser cannot make MP4 files: click to connect your HINA render server'}
      >
        {backendUrl || inBrowser ? <Film size={13} /> : <Server size={13} />}
        <span className="hidden md:inline">Export MP4</span>
        {!backendUrl && !inBrowser && <span className="hidden h-1.5 w-1.5 rounded-full bg-warn md:inline-block" aria-label="Backend not connected" />}
      </button>

      {job && (
        <div className="fixed bottom-4 right-4 z-40 w-[min(360px,calc(100vw-2rem))] animate-rise rounded-xl border border-line/10 bg-raised/95 p-4 shadow-2xl backdrop-blur" role="status">
          <div className="flex items-start gap-2.5">
            {job.state === 'rendering' ? (
              <Loader2 size={15} className="mt-0.5 animate-spin text-accent" />
            ) : job.state === 'done' || job.state === 'saved' ? (
              <CheckCircle2 size={15} className="mt-0.5 text-ok" />
            ) : (
              <X size={15} className="mt-0.5 text-err" />
            )}
            <div className="min-w-0 flex-1">
              <div className="text-[13px] font-medium text-ink">
                {job.state === 'rendering' ? `Rendering MP4 · ${Math.round(job.progress * 100)}%` : job.state === 'done' ? 'MP4 rendered' : job.state === 'saved' ? 'MP4 saved to your downloads' : 'Render failed'}
              </div>
              {job.state === 'rendering' && (
                <>
                  <div className="mt-2 h-1 overflow-hidden rounded-full bg-line/10">
                    <div className="h-full bg-accent transition-[width] duration-200" style={{ width: `${job.progress * 100}%` }} />
                  </div>
                  <div className="mt-1.5 font-mono text-[10px] text-faint">{job.stage ?? `${W}×${H} · ${comp.fps}fps · ${comp.duration}s`}</div>
                </>
              )}
              {job.state === 'saved' && (
                <p className="mt-1 font-mono text-[11px] text-dim">
                  {W}×{H} · {comp.fps}fps · {comp.duration}s · {(job.size / 1e6).toFixed(1)} MB
                </p>
              )}
              {job.state === 'error' && <p className="mt-1 text-xs leading-[1.5] text-err">{job.message}</p>}
              {job.state === 'done' && (
                <>
                  <div className="label-mono mt-3">ffprobe receipt</div>
                  {Object.keys(job.receipt.probe).length ? (
                    <dl className="mt-1.5 grid grid-cols-2 gap-x-3 gap-y-1 font-mono text-[11px]">
                      {Object.entries(job.receipt.probe).slice(0, 12).map(([k, v]) => (
                        <div key={k} className="contents">
                          <dt className="truncate text-faint">{LABELS[k] ?? k}</dt>
                          <dd className="truncate text-right text-ink">{String(v)}</dd>
                        </div>
                      ))}
                    </dl>
                  ) : (
                    <p className="mt-1 text-xs text-dim">The backend didn't send a receipt for this render.</p>
                  )}
                  {href && (
                    <a href={href} target="_blank" rel="noopener noreferrer" className="btn-primary mt-3 inline-flex text-xs">
                      Download MP4
                    </a>
                  )}
                </>
              )}
            </div>
            <button
              onClick={() => {
                if (job.state === 'rendering') ctrl.current?.abort();
                else setJob(null);
              }}
              className="btn-ghost !p-1"
              aria-label={job.state === 'rendering' ? 'Cancel render' : 'Close'}
            >
              <X size={13} />
            </button>
          </div>
        </div>
      )}
    </>
  );
}

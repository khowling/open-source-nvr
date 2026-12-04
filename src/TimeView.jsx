import React, { useEffect, useMemo, useRef, useState, useCallback } from 'react';
import { Button, Badge, Spinner, Text } from '@fluentui/react-components';

const ZOOM_LEVELS = [
  { label: '30m', ms: 30 * 60 * 1000, majorMs: 5 * 60 * 1000, minorMs: 60 * 1000 },
  { label: '2h', ms: 2 * 60 * 60 * 1000, majorMs: 30 * 60 * 1000, minorMs: 5 * 60 * 1000 },
  { label: '6h', ms: 6 * 60 * 60 * 1000, majorMs: 60 * 60 * 1000, minorMs: 15 * 60 * 1000 },
  { label: '24h', ms: 24 * 60 * 60 * 1000, majorMs: 4 * 60 * 60 * 1000, minorMs: 60 * 60 * 1000 },
];

const PLAYBACK_WINDOW_SEC = 300; // 5 minutes per scrub load

function formatTimestamp(ms) {
  if (!ms) return '--:--:--';
  const d = new Date(ms);
  const datePart = d.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' });
  const timePart = d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  return `${datePart} · ${timePart}`;
}

function formatTickTime(ms) {
  const d = new Date(ms);
  return d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
}

function formatDayShort(ms) {
  const d = new Date(ms);
  return d.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' });
}

function findRunForTimestamp(runs, ts) {
  if (!runs || runs.length === 0) return null;
  for (const r of runs) {
    if (ts >= r.startMs && ts <= r.endMs) {
      return { run: r, exact: true };
    }
  }
  // Find nearest run
  let nearest = runs[0];
  let bestDist = Math.min(Math.abs(ts - nearest.startMs), Math.abs(ts - nearest.endMs));
  for (const r of runs) {
    const dist = Math.min(Math.abs(ts - r.startMs), Math.abs(ts - r.endMs));
    if (dist < bestDist) {
      bestDist = dist;
      nearest = r;
    }
  }
  return { run: nearest, exact: false };
}

export function TimeView({ cameraKey, cameras, currentPlaying, playVideo, playerRef }) {
  const [timeline, setTimeline] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);
  const [zoomIdx, setZoomIdx] = useState(1); // default 2h window
  const [cursorMs, setCursorMs] = useState(null);
  const [isDragging, setIsDragging] = useState(false);
  const [playbackBaseMs, setPlaybackBaseMs] = useState(null);

  const trackRef = useRef(null);
  const dragStateRef = useRef({ active: false, startX: 0, startCursorMs: 0, moved: false });
  const wheelDebounceRef = useRef(null);

  const activeCamera = useMemo(() => {
    if (!cameras || cameras.length === 0) return null;
    return cameras.find(c => c.key === cameraKey) || cameras.find(c => c.enable_streaming) || cameras[0];
  }, [cameras, cameraKey]);

  const activeCameraKey = activeCamera?.key;
  const zoom = ZOOM_LEVELS[zoomIdx];
  const isLive = !currentPlaying?.mKey && currentPlaying?.cKey === activeCameraKey;

  const fetchTimeline = useCallback(() => {
    if (!activeCameraKey) return;
    setLoading(true);
    setError(null);
    fetch(`/api/timeline/${activeCameraKey}`)
      .then(res => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.json();
      })
      .then(data => {
        setTimeline(data);
        setCursorMs(prev => {
          if (prev !== null && data.earliestMs && data.latestMs && prev >= data.earliestMs && prev <= data.latestMs) {
            return prev;
          }
          return data.latestMs || Date.now();
        });
        setLoading(false);
      })
      .catch(err => {
        setError(String(err));
        setLoading(false);
      });
  }, [activeCameraKey]);

  // Reload timeline when selected camera changes
  useEffect(() => {
    setCursorMs(null);
    setPlaybackBaseMs(null);
    fetchTimeline();
  }, [fetchTimeline]);

  // Keep live cursor ticking when watching live
  useEffect(() => {
    if (!isLive || isDragging) return;
    const id = setInterval(() => {
      const now = Date.now();
      setCursorMs(now);
      setTimeline(prev => prev ? { ...prev, latestMs: Math.max(prev.latestMs || 0, now) } : prev);
    }, 1000);
    return () => clearInterval(id);
  }, [isLive, isDragging]);

  // Sync playhead with video playback position
  useEffect(() => {
    if (isLive || isDragging || playbackBaseMs === null) return;
    const video = playerRef?.current?.video;
    if (!video) return;
    const onTimeUpdate = () => {
      if (!dragStateRef.current.active && !Number.isNaN(video.currentTime)) {
        setCursorMs(playbackBaseMs + video.currentTime * 1000);
      }
    };
    video.addEventListener('timeupdate', onTimeUpdate);
    return () => video.removeEventListener('timeupdate', onTimeUpdate);
  }, [isLive, isDragging, playbackBaseMs, playerRef]);

  const seekAndPlay = useCallback((targetMs) => {
    if (!timeline || !activeCameraKey) return;
    const { runs, earliestMs, latestMs } = timeline;
    if (!runs || runs.length === 0 || !earliestMs || !latestMs) return;

    const clamped = Math.max(earliestMs, Math.min(latestMs, targetMs));

    // If within 6 seconds of the live edge, switch to live stream
    if (latestMs - clamped <= 6000 && Date.now() - latestMs < 30000) {
      setCursorMs(latestMs);
      setPlaybackBaseMs(null);
      playVideo(activeCameraKey);
      return;
    }

    const match = findRunForTimestamp(runs, clamped);
    if (!match) return;
    const { run } = match;
    const effectiveMs = Math.max(run.startMs, Math.min(run.endMs, clamped));
    const spanMs = Math.max(1, run.endMs - run.startMs);
    const ratio = (effectiveMs - run.startMs) / spanMs;
    const targetSeg = Math.min(
      run.endSeg,
      Math.max(run.startSeg, run.startSeg + Math.round(ratio * (run.endSeg - run.startSeg)))
    );

    const avgSec = Math.max(1, Math.round(run.avgSegSec || 2));
    const remainingSegs = Math.max(1, run.endSeg - targetSeg + 1);
    const maxSec = Math.min(PLAYBACK_WINDOW_SEC, remainingSegs * avgSec);

    setCursorMs(effectiveMs);
    setPlaybackBaseMs(effectiveMs);
    playVideo(activeCameraKey, `time-${targetSeg}`, targetSeg, maxSec, 0, 0, avgSec);
  }, [timeline, activeCameraKey, playVideo]);

  const goLive = useCallback(() => {
    if (!activeCameraKey) return;
    const now = timeline?.latestMs ? Math.max(timeline.latestMs, Date.now()) : Date.now();
    setCursorMs(now);
    setPlaybackBaseMs(null);
    playVideo(activeCameraKey);
  }, [activeCameraKey, timeline, playVideo]);

  const clampCursor = useCallback((ms) => {
    if (!timeline?.earliestMs || !timeline?.latestMs) return ms;
    return Math.max(timeline.earliestMs, Math.min(timeline.latestMs, ms));
  }, [timeline]);

  // Pointer drag handlers for Ring-style scrubbing
  const handlePointerDown = (e) => {
    if (!trackRef.current || cursorMs === null) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    dragStateRef.current = {
      active: true,
      startX: e.clientX,
      startCursorMs: cursorMs,
      moved: false,
    };
    setIsDragging(true);
  };

  const handlePointerMove = (e) => {
    if (!dragStateRef.current.active || !trackRef.current) return;
    const dx = e.clientX - dragStateRef.current.startX;
    if (Math.abs(dx) > 3) dragStateRef.current.moved = true;
    const width = trackRef.current.clientWidth || 1;
    const msPerPx = zoom.ms / width;
    // Dragging right slides timeline right -> moves cursor backwards in time (like Ring)
    const nextMs = clampCursor(dragStateRef.current.startCursorMs - dx * msPerPx);
    setCursorMs(nextMs);
  };

  const handlePointerUp = (e) => {
    if (!dragStateRef.current.active || !trackRef.current) return;
    const wasMoved = dragStateRef.current.moved;
    dragStateRef.current.active = false;
    setIsDragging(false);

    if (wasMoved) {
      seekAndPlay(cursorMs);
    } else {
      // Click-to-seek
      const rect = trackRef.current.getBoundingClientRect();
      const offsetFromCenterPx = e.clientX - (rect.left + rect.width / 2);
      const msPerPx = zoom.ms / (rect.width || 1);
      const clickedMs = clampCursor(cursorMs + offsetFromCenterPx * msPerPx);
      seekAndPlay(clickedMs);
    }
  };

  const handleWheel = (e) => {
    if (!trackRef.current || cursorMs === null) return;
    e.preventDefault();
    const width = trackRef.current.clientWidth || 1;
    const delta = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
    const nextMs = clampCursor(cursorMs + delta * (zoom.ms / width) * 0.75);
    setCursorMs(nextMs);
    if (wheelDebounceRef.current) clearTimeout(wheelDebounceRef.current);
    wheelDebounceRef.current = setTimeout(() => {
      seekAndPlay(nextMs);
    }, 250);
  };

  // Previous / Next movement navigation
  const movementsAsc = useMemo(() => {
    if (!timeline?.movements) return [];
    return [...timeline.movements].sort((a, b) => a.startMs - b.startMs);
  }, [timeline]);

  const jumpToMovement = (direction) => {
    if (movementsAsc.length === 0 || cursorMs === null) return;
    if (direction < 0) {
      // Find latest movement strictly before cursorMs - 3s
      for (let i = movementsAsc.length - 1; i >= 0; i--) {
        if (movementsAsc[i].startMs < cursorMs - 3000) {
          seekAndPlay(movementsAsc[i].startMs);
          return;
        }
      }
    } else {
      // Find earliest movement strictly after cursorMs + 3s
      for (let i = 0; i < movementsAsc.length; i++) {
        if (movementsAsc[i].startMs > cursorMs + 3000) {
          seekAndPlay(movementsAsc[i].startMs);
          return;
        }
      }
    }
  };

  // Compute visible window centered on cursorMs
  const windowStart = cursorMs !== null ? cursorMs - zoom.ms / 2 : 0;
  const windowEnd = cursorMs !== null ? cursorMs + zoom.ms / 2 : 0;

  const toPercent = (ms) => ((ms - windowStart) / zoom.ms) * 100;

  const ticks = useMemo(() => {
    if (cursorMs === null) return [];
    const result = [];
    const firstMinor = Math.ceil(windowStart / zoom.minorMs) * zoom.minorMs;
    for (let t = firstMinor; t <= windowEnd; t += zoom.minorMs) {
      const isMajor = t % zoom.majorMs === 0;
      const d = new Date(t);
      const isMidnight = isMajor && d.getHours() === 0 && d.getMinutes() === 0;
      result.push({ ms: t, pct: toPercent(t), isMajor, isMidnight });
    }
    return result;
  }, [cursorMs, windowStart, windowEnd, zoom]);

  const visibleRuns = useMemo(() => {
    if (!timeline?.runs || cursorMs === null) return [];
    return timeline.runs
      .filter(r => r.endMs >= windowStart && r.startMs <= windowEnd)
      .map(r => {
        const left = Math.max(0, toPercent(r.startMs));
        const right = Math.min(100, toPercent(r.endMs));
        return { ...r, left, width: Math.max(0.4, right - left) };
      });
  }, [timeline, cursorMs, windowStart, windowEnd]);

  const visibleMovements = useMemo(() => {
    if (!timeline?.movements || cursorMs === null) return [];
    return timeline.movements
      .filter(m => m.endMs >= windowStart && m.startMs <= windowEnd)
      .map(m => {
        const left = Math.max(0, toPercent(m.startMs));
        const right = Math.min(100, toPercent(m.endMs));
        return { ...m, left, width: Math.max(0.7, right - left) };
      });
  }, [timeline, cursorMs, windowStart, windowEnd]);

  // Movements in the current visible window (newest first) for quick tapping
  const windowMovementList = useMemo(() => {
    if (!timeline?.movements || cursorMs === null) return [];
    return timeline.movements.filter(m => m.endMs >= windowStart && m.startMs <= windowEnd);
  }, [timeline, cursorMs, windowStart, windowEnd]);

  if (!activeCamera) {
    return (
      <div className="timeview-empty">
        <Text>No cameras configured</Text>
      </div>
    );
  }

  return (
    <div className="timeview-container">
      {/* Header: camera + current scrubbed timestamp + Live button */}
      <div className="timeview-header">
        <div className="timeview-status">
          <span className="timeview-camera-name">{activeCamera.name}</span>
          <span className={`timeview-clock ${isLive ? 'is-live' : ''}`}>
            {isLive ? '● LIVE' : formatTimestamp(cursorMs)}
          </span>
        </div>
        <div className="timeview-actions">
          <Button
            size="small"
            appearance={isLive ? 'primary' : 'secondary'}
            onClick={goLive}
          >
            ● Live
          </Button>
          <Button size="small" appearance="subtle" onClick={fetchTimeline} title="Refresh timeline">
            ↻
          </Button>
        </div>
      </div>

      {loading && !timeline && (
        <div className="timeview-loading">
          <Spinner size="small" label="Loading timeline..." />
        </div>
      )}

      {error && (
        <div className="timeview-error">Failed to load timeline: {error}</div>
      )}

      {timeline && (!timeline.runs || timeline.runs.length === 0) && (
        <div className="timeview-empty">
          <Text>No recorded footage found for {activeCamera.name}</Text>
        </div>
      )}

      {timeline && timeline.runs && timeline.runs.length > 0 && cursorMs !== null && (
        <>
          {/* Zoom & transport controls */}
          <div className="timeview-controls">
            <div className="timeview-nav-btns">
              <Button size="small" appearance="subtle" onClick={() => jumpToMovement(-1)} title="Previous movement">
                ⏮ Event
              </Button>
              <Button size="small" appearance="subtle" onClick={() => seekAndPlay(cursorMs - 30_000)} title="Back 30s">
                -30s
              </Button>
              <Button size="small" appearance="subtle" onClick={() => seekAndPlay(cursorMs + 30_000)} title="Forward 30s">
                +30s
              </Button>
              <Button size="small" appearance="subtle" onClick={() => jumpToMovement(1)} title="Next movement">
                Event ⏭
              </Button>
            </div>
            <div className="timeview-zoom-btns">
              {ZOOM_LEVELS.map((z, i) => (
                <button
                  key={z.label}
                  className={`timeview-zoom-btn ${i === zoomIdx ? 'active' : ''}`}
                  onClick={() => setZoomIdx(i)}
                >
                  {z.label}
                </button>
              ))}
            </div>
          </div>

          {/* Ring-style scrubbable ruler */}
          <div
            ref={trackRef}
            className={`timeview-scrubber ${isDragging ? 'dragging' : ''}`}
            onPointerDown={handlePointerDown}
            onPointerMove={handlePointerMove}
            onPointerUp={handlePointerUp}
            onPointerCancel={handlePointerUp}
            onWheel={handleWheel}
          >
            {/* Recorded footage coverage track */}
            <div className="timeview-track-bg">
              {visibleRuns.map(r => (
                <div
                  key={r.startSeg}
                  className="timeview-run-bar"
                  style={{ left: `${r.left}%`, width: `${r.width}%` }}
                />
              ))}

              {/* Movement indicators */}
              {visibleMovements.map(m => {
                const tagSummary = m.tags?.length
                  ? m.tags.map(t => `${t.tag} ${Math.round(t.maxProbability * 100)}%`).join(', ')
                  : 'Motion';
                return (
                  <div
                    key={m.key}
                    className={`timeview-movement-bar ${m.matchesFilter ? 'filtered' : 'motion'}`}
                    style={{ left: `${m.left}%`, width: `${m.width}%` }}
                    title={`${formatTimestamp(m.startMs)} (${m.seconds}s) — ${tagSummary}`}
                  />
                );
              })}
            </div>

            {/* Time ticks & labels */}
            <div className="timeview-ticks">
              {ticks.map(t => (
                <div
                  key={t.ms}
                  className={`timeview-tick ${t.isMajor ? 'major' : 'minor'} ${t.isMidnight ? 'midnight' : ''}`}
                  style={{ left: `${t.pct}%` }}
                >
                  {t.isMajor && (
                    <span className="timeview-tick-label">
                      {t.isMidnight ? formatDayShort(t.ms) : formatTickTime(t.ms)}
                    </span>
                  )}
                </div>
              ))}
            </div>

            {/* Fixed center playhead */}
            <div className="timeview-playhead">
              <div className="timeview-playhead-cap" />
            </div>
          </div>

          <div className="timeview-legend">
            <span><i className="legend-dot recorded" /> Recorded</span>
            <span><i className="legend-dot motion" /> Motion</span>
            <span><i className="legend-dot filtered" /> Detected Object</span>
            <span className="timeview-range-hint">
              Drag ruler to scrub · {formatDayShort(timeline.earliestMs)} – {formatDayShort(timeline.latestMs)}
            </span>
          </div>

          {/* Events in current timeline window */}
          <div className="timeview-events-header">
            <Text weight="semibold" size={200}>
              Events in view ({windowMovementList.length})
            </Text>
          </div>
          <div className="timeview-events-list">
            {windowMovementList.length === 0 ? (
              <div className="timeview-events-empty">No movement events in this time window</div>
            ) : (
              windowMovementList.map(m => {
                const isNearCursor = cursorMs >= m.startMs - 2000 && cursorMs <= m.endMs + 2000;
                return (
                  <div
                    key={m.key}
                    className={`timeview-event-row ${m.matchesFilter ? 'filtered' : ''} ${isNearCursor ? 'active' : ''}`}
                    onClick={() => seekAndPlay(m.startMs)}
                  >
                    <span className={`timeview-event-dot ${m.matchesFilter ? 'filtered' : 'motion'}`} />
                    <span className="timeview-event-time">
                      {new Date(m.startMs).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', second: '2-digit' })}
                    </span>
                    <span className="timeview-event-dur">{m.seconds}s</span>
                    <div className="timeview-event-tags">
                      {m.tags && m.tags.length > 0 ? (
                        m.tags.map((t, idx) => (
                          <Badge
                            key={idx}
                            size="small"
                            appearance={m.matchesFilter ? 'filled' : 'outline'}
                            color={m.matchesFilter ? 'brand' : 'informative'}
                          >
                            {t.tag} {Math.round(t.maxProbability * 100)}%
                          </Badge>
                        ))
                      ) : (
                        <span className="timeview-event-motion-label">Motion</span>
                      )}
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </>
      )}
    </div>
  );
}

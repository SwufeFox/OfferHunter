"use client";

import { useCallback, useEffect, useId, useRef, useState } from "react";

const STORAGE_KEY = "offerhunt_dino_hi";

const W = 520;
const H = 128;
const GROUND_Y = 104;
const DINO_X = 44;
const DINO_W = 22;
const DINO_H = 26;
const GRAVITY = 0.68;
const JUMP_V = -10.8;

type GameStatus = "idle" | "playing" | "paused" | "over";

interface Obstacle {
  x: number;
  w: number;
  h: number;
}

interface Cloud {
  x: number;
  y: number;
}

interface GameState {
  dinoY: number;
  dinoVy: number;
  legTick: number;
  speed: number;
  distance: number;
  lastScore: number;
  nextSpawn: number;
  obstacles: Obstacle[];
  clouds: Cloud[];
  rafId: number;
}

function createInitialGameState(): GameState {
  return {
    dinoY: GROUND_Y - DINO_H,
    dinoVy: 0,
    legTick: 0,
    speed: 4.6,
    distance: 0,
    lastScore: 0,
    nextSpawn: 70,
    obstacles: [],
    clouds: [
      { x: 140, y: 26 },
      { x: 320, y: 18 },
      { x: 460, y: 32 },
    ],
    rafId: 0,
  };
}

const STATUS_LABELS: Record<GameStatus, string> = {
  idle: "待开始",
  playing: "进行中",
  paused: "已暂停",
  over: "已结束",
};

export function DinoRunnerGame() {
  const canvasId = useId();
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const pauseButtonRef = useRef<HTMLButtonElement>(null);
  const gameRef = useRef<GameState>(createInitialGameState());

  const [score, setScore] = useState(0);
  const [hiScore, setHiScore] = useState(0);
  const [status, setStatus] = useState<GameStatus>("idle");
  const [isHidden, setIsHidden] = useState(false);
  const [liveAnnouncement, setLiveAnnouncement] = useState("");

  const statusRef = useRef<GameStatus>("idle");
  const hiScoreRef = useRef(0);
  const isHiddenRef = useRef(false);

  const stopLoop = useCallback(() => {
    const game = gameRef.current;
    if (game.rafId) {
      cancelAnimationFrame(game.rafId);
      game.rafId = 0;
    }
  }, []);

  const drawFrame = useCallback(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const targetW = W * dpr;
    const targetH = H * dpr;
    if (canvas.width !== targetW || canvas.height !== targetH) {
      canvas.width = targetW;
      canvas.height = targetH;
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    const game = gameRef.current;
    const currentStatus = statusRef.current;

    ctx.clearRect(0, 0, W, H);

    // Subtle clouds
    ctx.fillStyle = "#e4e4e7";
    for (const c of game.clouds) {
      ctx.fillRect(c.x, c.y, 24, 5);
      ctx.fillRect(c.x + 5, c.y - 3, 14, 4);
    }

    // Ground line
    ctx.fillStyle = "#d4d4d8";
    ctx.fillRect(0, GROUND_Y, W, 1.5);

    // Obstacles
    for (const o of game.obstacles) {
      ctx.fillStyle = "#52525b";
      const top = GROUND_Y - o.h;
      const trunkW = Math.max(6, Math.floor(o.w * 0.45));
      const trunkX = o.x + Math.floor((o.w - trunkW) / 2);
      ctx.fillRect(trunkX, top, trunkW, o.h);
      // Left & right arms
      ctx.fillRect(o.x, top + 6, Math.floor(o.w * 0.35), 4);
      ctx.fillRect(o.x, top + 2, 3, 8);
      ctx.fillRect(o.x + o.w - Math.floor(o.w * 0.35), top + 9, Math.floor(o.w * 0.35), 4);
      ctx.fillRect(o.x + o.w - 3, top + 5, 3, 8);
    }

    // Dino
    const x = DINO_X;
    const y = game.dinoY;
    const running = currentStatus === "playing";
    const dead = currentStatus === "over";

    ctx.fillStyle = "#27272a";
    // Head
    ctx.fillRect(x + 9, y, 13, 10);
    // Snout
    ctx.fillRect(x + 18, y + 6, 4, 4);
    // Eye
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(x + 13, y + 2, 2.5, 2.5);
    if (dead) {
      ctx.fillStyle = "#27272a";
      ctx.fillRect(x + 13.7, y + 2.7, 1, 1);
    }
    // Body & tail
    ctx.fillStyle = "#27272a";
    ctx.fillRect(x + 4, y + 9, 13, 11);
    ctx.fillRect(x, y + 11, 5, 6);
    // Arm
    ctx.fillRect(x + 17, y + 12, 3, 2);
    // Legs
    const step = running && y >= GROUND_Y - DINO_H - 0.5 ? Math.floor(game.legTick / 6) % 2 : 0;
    if (step === 0) {
      ctx.fillRect(x + 6, y + 20, 3, 6);
      ctx.fillRect(x + 12, y + 20, 3, 4);
    } else {
      ctx.fillRect(x + 6, y + 20, 3, 4);
      ctx.fillRect(x + 12, y + 20, 3, 6);
    }

    if (currentStatus === "idle") {
      ctx.fillStyle = "#71717a";
      ctx.font = "12px system-ui, sans-serif";
      ctx.textAlign = "center";
      ctx.fillText("点击或聚焦画布后按空格 / ↑ 跳跃", W / 2, 54);
    } else if (currentStatus === "paused") {
      ctx.fillStyle = "#52525b";
      ctx.font = "600 12px system-ui, sans-serif";
      ctx.textAlign = "center";
      ctx.fillText("已暂停 · 点击继续或聚焦后按空格", W / 2, 54);
    } else if (currentStatus === "over") {
      ctx.fillStyle = "#27272a";
      ctx.font = "600 13px system-ui, sans-serif";
      ctx.textAlign = "center";
      ctx.fillText("GAME OVER · 点击或聚焦后按空格重来", W / 2, 54);
    }
  }, []);

  const startLoop = useCallback(() => {
    const game = gameRef.current;
    if (game.rafId || statusRef.current !== "playing" || isHiddenRef.current) {
      return;
    }

    const tick = () => {
      game.rafId = 0;
      if (statusRef.current !== "playing" || isHiddenRef.current) {
        return;
      }

      for (const c of game.clouds) {
        c.x -= game.speed * 0.14;
        if (c.x < -30) c.x = W + 20;
      }

      game.legTick++;
      game.distance += game.speed * 0.12;
      game.speed = Math.min(9.5, 4.6 + game.distance / 380);
      const curScore = Math.floor(game.distance);
      if (curScore !== game.lastScore) {
        game.lastScore = curScore;
        setScore(curScore);
      }

      game.dinoVy += GRAVITY;
      game.dinoY += game.dinoVy;
      if (game.dinoY > GROUND_Y - DINO_H) {
        game.dinoY = GROUND_Y - DINO_H;
        game.dinoVy = 0;
      }

      game.nextSpawn -= 1;
      if (game.nextSpawn <= 0) {
        const tall = Math.random() > 0.45;
        game.obstacles.push({
          x: W + 10,
          w: tall ? 16 : 13,
          h: tall ? 28 : 20,
        });
        game.nextSpawn = Math.max(36, Math.floor(62 - game.speed * 2.5 + Math.random() * 34));
      }

      for (const o of game.obstacles) {
        o.x -= game.speed;
      }
      game.obstacles = game.obstacles.filter((o) => o.x + o.w > -10);

      // Forgiving hitbox
      const hit = game.obstacles.some(
        (o) =>
          DINO_X + 5 < o.x + o.w - 2 &&
          DINO_X + DINO_W - 4 > o.x + 2 &&
          game.dinoY + DINO_H - 3 > GROUND_Y - o.h + 3,
      );

      if (hit) {
        statusRef.current = "over";
        setStatus("over");
        const nextHi = Math.max(hiScoreRef.current, curScore);
        hiScoreRef.current = nextHi;
        setHiScore(nextHi);
        try {
          localStorage.setItem(STORAGE_KEY, String(nextHi));
        } catch {
          // ignore storage errors
        }
        setLiveAnnouncement(`游戏结束，得分 ${curScore}，最高分 ${nextHi}`);
        drawFrame();
        return;
      }

      drawFrame();
      game.rafId = requestAnimationFrame(tick);
    };

    game.rafId = requestAnimationFrame(tick);
  }, [drawFrame]);

  const resetRun = useCallback(() => {
    stopLoop();
    const game = gameRef.current;
    game.dinoY = GROUND_Y - DINO_H;
    game.dinoVy = 0;
    game.legTick = 0;
    game.speed = 4.6;
    game.distance = 0;
    game.lastScore = 0;
    game.nextSpawn = 55;
    game.obstacles = [];
    setScore(0);
    statusRef.current = "playing";
    setStatus("playing");
    setLiveAnnouncement("小游戏已开始");
    drawFrame();
    startLoop();
  }, [drawFrame, startLoop, stopLoop]);

  const pauseRun = useCallback(
    (announce = true) => {
      if (statusRef.current !== "playing") return;
      stopLoop();
      statusRef.current = "paused";
      setStatus("paused");
      if (announce) {
        setLiveAnnouncement(`小游戏已暂停，当前分数 ${gameRef.current.lastScore}`);
      }
      if (!isHiddenRef.current) {
        drawFrame();
      }
    },
    [drawFrame, stopLoop],
  );

  const resumeRun = useCallback(() => {
    if (statusRef.current !== "paused" || isHiddenRef.current) return;
    statusRef.current = "playing";
    setStatus("playing");
    setLiveAnnouncement("小游戏已继续");
    drawFrame();
    startLoop();
  }, [drawFrame, startLoop]);

  const jump = useCallback(() => {
    if (isHiddenRef.current) return;
    const game = gameRef.current;
    if (statusRef.current === "idle" || statusRef.current === "over") {
      resetRun();
      game.dinoVy = JUMP_V;
      return;
    }
    if (statusRef.current === "paused") {
      resumeRun();
      if (game.dinoY >= GROUND_Y - DINO_H - 0.5) {
        game.dinoVy = JUMP_V;
      }
      return;
    }
    if (game.dinoY >= GROUND_Y - DINO_H - 0.5) {
      game.dinoVy = JUMP_V;
    }
  }, [resetRun, resumeRun]);

  useEffect(() => {
    try {
      const saved = Number(localStorage.getItem(STORAGE_KEY) || "0");
      if (Number.isFinite(saved) && saved > 0) {
        hiScoreRef.current = saved;
        setHiScore(saved);
      }
    } catch {
      // ignore storage errors
    }
  }, []);

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
      return;
    }
    const mq = window.matchMedia("(prefers-reduced-motion: reduce)");
    const applyReducedMotion = (matches: boolean) => {
      if (!matches) return;
      stopLoop();
      if (statusRef.current === "playing") {
        statusRef.current = "paused";
        setStatus("paused");
      }
      isHiddenRef.current = true;
      setIsHidden(true);
    };

    applyReducedMotion(mq.matches);

    const onChange = (event: MediaQueryListEvent) => {
      applyReducedMotion(event.matches);
    };

    if (typeof mq.addEventListener === "function") {
      mq.addEventListener("change", onChange);
      return () => mq.removeEventListener("change", onChange);
    }
    if (typeof mq.addListener === "function") {
      mq.addListener(onChange);
      return () => mq.removeListener(onChange);
    }
  }, [stopLoop]);

  useEffect(() => {
    if (!isHidden) {
      drawFrame();
    }
  }, [isHidden, drawFrame]);

  useEffect(() => {
    return () => {
      stopLoop();
    };
  }, [stopLoop]);

  const handleTogglePause = () => {
    if (statusRef.current === "playing") {
      pauseRun();
    } else if (statusRef.current === "paused") {
      resumeRun();
    }
  };

  const handleToggleHidden = () => {
    if (isHiddenRef.current) {
      isHiddenRef.current = false;
      setIsHidden(false);
    } else {
      if (statusRef.current === "playing") {
        pauseRun(true);
      } else {
        stopLoop();
      }
      isHiddenRef.current = true;
      setIsHidden(true);
    }
  };

  const handleCanvasKeyDown = (e: React.KeyboardEvent<HTMLCanvasElement>) => {
    if (e.code === "Escape") {
      e.preventDefault();
      pauseRun();
      e.currentTarget.blur();
      return;
    }
    if (e.code !== "Space" && e.code !== "ArrowUp") return;
    e.preventDefault();
    jump();
  };

  const handleCanvasPointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    e.preventDefault();
    e.currentTarget.focus({ preventScroll: true });
    jump();
  };

  const handleCanvasBlur = (e: React.FocusEvent<HTMLCanvasElement>) => {
    if (statusRef.current === "playing" && e.relatedTarget !== pauseButtonRef.current) {
      pauseRun();
    }
  };

  const canTogglePause = status === "playing" || status === "paused";
  const buttonClassName =
    "rounded-full px-2 py-0.5 text-[11px] font-medium text-[var(--md-sys-color-on-surface-variant)] transition-colors hover:bg-[var(--md-sys-color-surface-container-low)] hover:text-[var(--md-sys-color-on-surface)] disabled:cursor-not-allowed disabled:opacity-40";

  return (
    <div className="mt-3 rounded-2xl border border-[var(--md-sys-color-outline-variant)]/70 bg-white px-3.5 py-2.5">
      <div
        className={`${isHidden ? "" : "mb-1 "}flex flex-wrap items-center justify-between gap-2 text-[11px] text-[var(--md-sys-color-on-surface-variant)]`}
      >
        <span className="font-medium text-[var(--md-sys-color-on-surface)]">
          等待小游戏 · 跳过障碍
        </span>
        <div className="flex items-center gap-2">
          <span className="font-mono tabular-nums">
            {hiScore > 0 ? `HI ${String(hiScore).padStart(4, "0")}  ` : ""}
            {String(score).padStart(4, "0")}
            {!isHidden && status === "idle" ? " · 点击或聚焦按 Space" : ""}
          </span>
          {!isHidden && (
            <button
              ref={pauseButtonRef}
              type="button"
              disabled={!canTogglePause}
              onClick={handleTogglePause}
              aria-pressed={status === "paused"}
              aria-label={status === "paused" ? "继续小游戏" : "暂停小游戏"}
              className={buttonClassName}
            >
              {status === "paused" ? "继续" : "暂停"}
            </button>
          )}
          <button
            type="button"
            onClick={handleToggleHidden}
            aria-expanded={!isHidden}
            aria-controls={canvasId}
            aria-label={isHidden ? "显示小游戏" : "隐藏小游戏"}
            className={buttonClassName}
          >
            {isHidden ? "显示" : "隐藏"}
          </button>
        </div>
      </div>

      {!isHidden && (
        <canvas
          id={canvasId}
          ref={canvasRef}
          tabIndex={0}
          role="application"
          aria-roledescription="mini-game"
          aria-label="Chrome 风格小恐龙跳跃小游戏，聚焦画布后按空格键或上方向键跳跃，按 Escape 暂停并退出焦点"
          onKeyDown={handleCanvasKeyDown}
          onPointerDown={handleCanvasPointerDown}
          onBlur={handleCanvasBlur}
          className="mx-auto block h-[128px] w-full max-w-[520px] cursor-pointer touch-none select-none rounded-lg focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--md-sys-color-primary)]"
        >
          {`等待小游戏：跳过障碍。点击或聚焦画布后按空格键或上方向键跳跃，按 Escape 暂停并退出焦点。当前状态：${STATUS_LABELS[status]}，当前分数 ${score}，最高分 ${hiScore}。`}
        </canvas>
      )}

      <div className="sr-only" role="status" aria-live="polite" aria-atomic="true">
        {liveAnnouncement}
      </div>
    </div>
  );
}

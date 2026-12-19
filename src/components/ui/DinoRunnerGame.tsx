"use client";

import { useEffect, useRef, useState } from "react";

const STORAGE_KEY = "offerhunt_dino_hi";

interface Obstacle {
  x: number;
  w: number;
  h: number;
}

export function DinoRunnerGame() {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [score, setScore] = useState(0);
  const [hiScore, setHiScore] = useState(0);
  const [status, setStatus] = useState<"idle" | "playing" | "over">("idle");
  const statusRef = useRef<"idle" | "playing" | "over">("idle");

  useEffect(() => {
    try {
      const saved = Number(localStorage.getItem(STORAGE_KEY) || "0");
      if (Number.isFinite(saved) && saved > 0) setHiScore(saved);
    } catch {
      // ignore storage errors
    }
  }, []);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const W = 520;
    const H = 128;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = W * dpr;
    canvas.height = H * dpr;
    ctx.scale(dpr, dpr);

    const GROUND_Y = 104;
    const DINO_X = 44;
    const DINO_W = 22;
    const DINO_H = 26;
    const GRAVITY = 0.68;
    const JUMP_V = -10.8;

    let dinoY = GROUND_Y - DINO_H;
    let dinoVy = 0;
    let legTick = 0;
    let speed = 4.6;
    let distance = 0;
    let lastScore = 0;
    let nextSpawn = 70;
    let obstacles: Obstacle[] = [];
    const clouds = [
      { x: 140, y: 26 },
      { x: 320, y: 18 },
      { x: 460, y: 32 },
    ];
    let rafId = 0;

    function resetRun() {
      dinoY = GROUND_Y - DINO_H;
      dinoVy = 0;
      speed = 4.6;
      distance = 0;
      lastScore = 0;
      nextSpawn = 55;
      obstacles = [];
      setScore(0);
      statusRef.current = "playing";
      setStatus("playing");
    }

    function jump() {
      if (statusRef.current === "idle" || statusRef.current === "over") {
        resetRun();
        dinoVy = JUMP_V;
        return;
      }
      if (dinoY >= GROUND_Y - DINO_H - 0.5) {
        dinoVy = JUMP_V;
      }
    }

    function drawDino(x: number, y: number, running: boolean, dead: boolean) {
      ctx!.fillStyle = "#27272a";
      // Head
      ctx!.fillRect(x + 9, y, 13, 10);
      // Snout
      ctx!.fillRect(x + 18, y + 6, 4, 4);
      // Eye
      ctx!.fillStyle = "#ffffff";
      ctx!.fillRect(x + 13, y + 2, 2.5, 2.5);
      if (dead) {
        ctx!.fillStyle = "#27272a";
        ctx!.fillRect(x + 13.7, y + 2.7, 1, 1);
      }
      // Body & tail
      ctx!.fillStyle = "#27272a";
      ctx!.fillRect(x + 4, y + 9, 13, 11);
      ctx!.fillRect(x, y + 11, 5, 6);
      // Arm
      ctx!.fillRect(x + 17, y + 12, 3, 2);
      // Legs
      const step = running && y >= GROUND_Y - DINO_H - 0.5 ? Math.floor(legTick / 6) % 2 : 0;
      if (step === 0) {
        ctx!.fillRect(x + 6, y + 20, 3, 6);
        ctx!.fillRect(x + 12, y + 20, 3, 4);
      } else {
        ctx!.fillRect(x + 6, y + 20, 3, 4);
        ctx!.fillRect(x + 12, y + 20, 3, 6);
      }
    }

    function drawCactus(o: Obstacle) {
      ctx!.fillStyle = "#52525b";
      const top = GROUND_Y - o.h;
      const trunkW = Math.max(6, Math.floor(o.w * 0.45));
      const trunkX = o.x + Math.floor((o.w - trunkW) / 2);
      ctx!.fillRect(trunkX, top, trunkW, o.h);
      // Left & right arms
      ctx!.fillRect(o.x, top + 6, Math.floor(o.w * 0.35), 4);
      ctx!.fillRect(o.x, top + 2, 3, 8);
      ctx!.fillRect(o.x + o.w - Math.floor(o.w * 0.35), top + 9, Math.floor(o.w * 0.35), 4);
      ctx!.fillRect(o.x + o.w - 3, top + 5, 3, 8);
    }

    function frame() {
      ctx!.clearRect(0, 0, W, H);

      // Subtle clouds
      ctx!.fillStyle = "#e4e4e7";
      for (const c of clouds) {
        if (statusRef.current === "playing") {
          c.x -= speed * 0.14;
          if (c.x < -30) c.x = W + 20;
        }
        ctx!.fillRect(c.x, c.y, 24, 5);
        ctx!.fillRect(c.x + 5, c.y - 3, 14, 4);
      }

      // Ground line
      ctx!.fillStyle = "#d4d4d8";
      ctx!.fillRect(0, GROUND_Y, W, 1.5);

      if (statusRef.current === "playing") {
        legTick++;
        distance += speed * 0.12;
        speed = Math.min(9.5, 4.6 + distance / 380);
        const curScore = Math.floor(distance);
        if (curScore !== lastScore) {
          lastScore = curScore;
          setScore(curScore);
        }

        dinoVy += GRAVITY;
        dinoY += dinoVy;
        if (dinoY > GROUND_Y - DINO_H) {
          dinoY = GROUND_Y - DINO_H;
          dinoVy = 0;
        }

        nextSpawn -= 1;
        if (nextSpawn <= 0) {
          const tall = Math.random() > 0.45;
          obstacles.push({
            x: W + 10,
            w: tall ? 16 : 13,
            h: tall ? 28 : 20,
          });
          nextSpawn = Math.max(36, Math.floor(62 - speed * 2.5 + Math.random() * 34));
        }

        for (const o of obstacles) {
          o.x -= speed;
        }
        obstacles = obstacles.filter((o) => o.x + o.w > -10);

        // Forgiving hitbox
        const hit = obstacles.some(
          (o) =>
            DINO_X + 5 < o.x + o.w - 2 &&
            DINO_X + DINO_W - 4 > o.x + 2 &&
            dinoY + DINO_H - 3 > GROUND_Y - o.h + 3,
        );
        if (hit) {
          statusRef.current = "over";
          setStatus("over");
          setHiScore((prev) => {
            const next = Math.max(prev, curScore);
            try {
              localStorage.setItem(STORAGE_KEY, String(next));
            } catch {
              // ignore
            }
            return next;
          });
        }
      }

      for (const o of obstacles) drawCactus(o);
      drawDino(DINO_X, dinoY, statusRef.current === "playing", statusRef.current === "over");

      if (statusRef.current === "idle") {
        ctx!.fillStyle = "#71717a";
        ctx!.font = "12px system-ui, sans-serif";
        ctx!.textAlign = "center";
        ctx!.fillText("按空格 / 点击屏幕跳跃，边等边玩", W / 2, 54);
      } else if (statusRef.current === "over") {
        ctx!.fillStyle = "#27272a";
        ctx!.font = "600 13px system-ui, sans-serif";
        ctx!.textAlign = "center";
        ctx!.fillText("GAME OVER · 点击或按空格重来", W / 2, 54);
      }

      rafId = requestAnimationFrame(frame);
    }

    function onKeyDown(e: KeyboardEvent) {
      if (e.code !== "Space" && e.code !== "ArrowUp") return;
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
      e.preventDefault();
      jump();
    }

    function onPointerDown(e: PointerEvent) {
      e.preventDefault();
      jump();
    }

    window.addEventListener("keydown", onKeyDown);
    canvas.addEventListener("pointerdown", onPointerDown);
    rafId = requestAnimationFrame(frame);

    return () => {
      cancelAnimationFrame(rafId);
      window.removeEventListener("keydown", onKeyDown);
      canvas.removeEventListener("pointerdown", onPointerDown);
    };
  }, []);

  return (
    <div className="mt-3 rounded-2xl border border-[var(--md-sys-color-outline-variant)]/70 bg-white px-3.5 py-2.5">
      <div className="mb-1 flex items-center justify-between text-[11px] text-[var(--md-sys-color-on-surface-variant)]">
        <span className="font-medium text-[var(--md-sys-color-on-surface)]">
          等待小游戏 · 跳过障碍
        </span>
        <span className="font-mono tabular-nums">
          {hiScore > 0 ? `HI ${String(hiScore).padStart(4, "0")}  ` : ""}
          {String(score).padStart(4, "0")}
          {status === "idle" ? " · Space / Tap" : ""}
        </span>
      </div>
      <canvas
        ref={canvasRef}
        className="block h-[128px] w-full max-w-[520px] cursor-pointer touch-none select-none mx-auto"
        aria-label="Chrome 风格小恐龙跳跃小游戏，按空格或点击跳跃"
      />
    </div>
  );
}

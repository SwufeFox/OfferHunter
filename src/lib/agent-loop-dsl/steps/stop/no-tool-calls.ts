import type { Stop } from "../../core/types";
import { toolCalls } from "../../lib/msg";

export const noToolCalls: Stop = ({ reply }) => toolCalls(reply).length === 0;

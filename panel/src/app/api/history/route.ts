import type { NextRequest } from "next/server";

import { failed, refuse } from "@/server/error";
import { getHistory } from "@/server/read";

const MAX_RANGE = 366 * 24 * 60 * 60 * 1000;

export async function GET(request: NextRequest) {
  const time = (name: string) => {
    const text = request.nextUrl.searchParams.get(name) ?? "";
    return /^\d{1,15}$/.test(text) ? Number(text) : NaN;
  };
  const [from, to] = [time("from"), time("to")];
  if (!(from < to && to - from <= MAX_RANGE)) return refuse("Ese periodo no se puede consultar", 400);
  try {
    return Response.json({ ok: true, error: null, data: await getHistory(from, to) });
  } catch (error) {
    return failed(error);
  }
}

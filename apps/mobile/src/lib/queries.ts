/** React Query hooks over the API client. Keys live here so invalidation stays consistent. */
import React from "react";
import { QueryClient, useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { Category, ChartRange, FeedTab, Leaderboard, Me, Order } from "@forefi/shared-types";
import { api, ApiError, getToken, WS_URL } from "./api";
import { useAuth } from "./auth";

export const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 15_000,
      retry: (n, e) => !(e instanceof ApiError && e.status >= 400 && e.status < 500) && n < 2,
      refetchOnWindowFocus: false,
    },
  },
});

export const K = {
  me: ["me"] as const,
  balance: ["balance"] as const,
  portfolio: ["portfolio"] as const,
  wallet: ["wallet"] as const,
  notifications: ["notifications"] as const,
  feed: (tab: FeedTab) => ["feed", tab] as const,
  events: (category: Category, sort?: string) => ["events", category, sort ?? ""] as const,
  event: (id: string) => ["event", id] as const,
  chart: (id: string, range: ChartRange) => ["chart", id, range] as const,
  underlying: (id: string, range: ChartRange) => ["underlying", id, range] as const,
  comments: (id: string) => ["comments", id] as const,
  search: (q: string) => ["search", q] as const,
  sharps: ["sharps"] as const,
  user: (id: string) => ["user", id] as const,
  leaderboard: (p: Leaderboard["period"]) => ["leaderboard", p] as const,
  order: (id: string) => ["order", id] as const,
  settlement: (id: string) => ["settlement", id] as const,
  coverage: ["coverage"] as const,
  rounds: ["rounds"] as const,
  advanced: ["advanced"] as const,
};

/** Everything money-related changes after a fill, a deposit or a settlement. */
export function refreshMoney(qc: QueryClient = queryClient) {
  void qc.invalidateQueries({ queryKey: K.balance });
  void qc.invalidateQueries({ queryKey: K.portfolio });
  void qc.invalidateQueries({ queryKey: K.wallet });
}

export function useMe() {
  const { authenticated } = useAuth();
  return useQuery({ queryKey: K.me, queryFn: api.session, enabled: authenticated, staleTime: 60_000 });
}
export function useSetMe() {
  const qc = useQueryClient();
  return (me: Me) => qc.setQueryData(K.me, me);
}
export const useBalance = () => {
  const { authenticated } = useAuth();
  return useQuery({ queryKey: K.balance, queryFn: api.balance, enabled: authenticated, refetchInterval: 30_000 });
};
export const usePortfolio = () => useQuery({ queryKey: K.portfolio, queryFn: api.portfolio });
export const useWallet = () => useQuery({ queryKey: K.wallet, queryFn: api.wallet });
export const useNotifications = () => useQuery({ queryKey: K.notifications, queryFn: api.notifications });

export const useFeed = (tab: FeedTab) =>
  useInfiniteQuery({
    queryKey: K.feed(tab),
    queryFn: ({ pageParam }) => api.feed(tab, pageParam),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.next ?? undefined,
    // Live carries Quick rounds that open and close every few minutes.
    refetchInterval: tab === "live" ? 15_000 : false,
  });

export const useEvents = (category: Category, sort?: string) =>
  useInfiniteQuery({
    queryKey: K.events(category, sort),
    queryFn: ({ pageParam }) => api.events({ category, sort, cursor: pageParam, limit: 20 }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.next ?? undefined,
  });

export const useEvent = (id: string | undefined) => useQuery({ queryKey: K.event(id ?? ""), queryFn: () => api.event(id!), enabled: !!id, refetchInterval: 20_000 });
export const useChart = (id: string | undefined, range: ChartRange) => useQuery({ queryKey: K.chart(id ?? "", range), queryFn: () => api.chart(id!, range), enabled: !!id, staleTime: 60_000 });
export const useUnderlying = (id: string | undefined, range: ChartRange, enabled = true) => useQuery({ queryKey: K.underlying(id ?? "", range), queryFn: () => api.underlying(id!, range), enabled: !!id && enabled, staleTime: 20_000, refetchInterval: 30_000 });
export const useComments = (id: string | undefined) => useQuery({ queryKey: K.comments(id ?? ""), queryFn: () => api.comments(id!), enabled: !!id, refetchInterval: 10_000 });
export const useSearch = (q: string) => useQuery({ queryKey: K.search(q), queryFn: () => api.search(q), enabled: q.trim().length >= 2 });
export const useSharps = () => useQuery({ queryKey: K.sharps, queryFn: api.sharps });
export const useUser = (id: string | undefined) => useQuery({ queryKey: K.user(id ?? ""), queryFn: () => api.user(id!), enabled: !!id });
export const useLeaderboard = (p: Leaderboard["period"]) => useQuery({ queryKey: K.leaderboard(p), queryFn: () => api.leaderboard(p) });
/** Live Quick rounds, soonest close first. Rounds last minutes, so this refreshes on its own. */
export const useRounds = () => useQuery({ queryKey: K.rounds, queryFn: () => api.rounds(), refetchInterval: 15_000 });
export const useCoverage = () => useQuery({ queryKey: K.coverage, queryFn: api.coverage, staleTime: 60_000 });
/** Create flow (D6): what can settle a crew market. Lists change slowly; searches wait for 2–3 letters. */
export const useCrewPrices = (q: string) => useQuery({ queryKey: ["crew-data", "prices", q.trim()], queryFn: () => api.crewPrices(q.trim()), staleTime: 3_600_000 });
export const useCrewCities = (q: string) => useQuery({ queryKey: ["crew-data", "cities", q.trim()], queryFn: () => api.crewCities(q.trim()), enabled: q.trim().length >= 2, staleTime: 3_600_000 });
export const useCrewEcon = () => useQuery({ queryKey: ["crew-data", "econ"], queryFn: api.crewEcon, staleTime: 600_000 });
export const useCrewFixtures = (q: string) => useQuery({ queryKey: ["crew-data", "fixtures", q.trim()], queryFn: () => api.crewFixtures(q.trim()), enabled: q.trim().length >= 3, staleTime: 300_000, retry: false });
export const useSettlement = (id: string | undefined) => useQuery({ queryKey: K.settlement(id ?? ""), queryFn: () => api.settlement(id!), enabled: !!id });

const RUNNING = new Set<Order["state"]>(["placing", "needs_signature"]);
/** Polls while the order is still running (the websocket usually gets there first). */
export const useOrder = (id: string | undefined) =>
  useQuery({
    queryKey: K.order(id ?? ""),
    queryFn: () => api.order(id!),
    enabled: !!id,
    refetchInterval: (q) => (q.state.data && !RUNNING.has(q.state.data.state) ? false : 2_000),
  });

export function useFollow() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ userId, on }: { userId: string; on: boolean }) => api.follow(userId, on),
    onSettled: (_d, _e, v) => {
      void qc.invalidateQueries({ queryKey: K.sharps });
      void qc.invalidateQueries({ queryKey: K.user(v.userId) });
      void qc.invalidateQueries({ queryKey: ["feed"] });
      void qc.invalidateQueries({ queryKey: K.me });
    },
  });
}

/**
 * One websocket for the session: order progress, balance, prices, notifications.
 * Mount once (root layout). Reconnects with backoff; polling in the hooks above
 * covers the gaps.
 */
export function useRealtime() {
  const { authenticated } = useAuth();
  const qc = useQueryClient();
  React.useEffect(() => {
    if (!authenticated) return;
    let ws: WebSocket | null = null;
    let closed = false;
    let retry = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const open = async () => {
      const token = await getToken();
      if (closed || !token) return;
      ws = new WebSocket(`${WS_URL}?token=${encodeURIComponent(token)}`);
      ws.onopen = () => {
        retry = 0;
      };
      ws.onmessage = (ev) => {
        let m: { type?: string; order?: Order; marketId?: string } | null = null;
        try {
          m = JSON.parse(String(ev.data));
        } catch {
          return;
        }
        if (!m) return;
        if (m.type === "order" && m.order) {
          qc.setQueryData(K.order(m.order.id), m.order);
          if (!RUNNING.has(m.order.state)) refreshMoney(qc);
        } else if (m.type === "balance") refreshMoney(qc);
        else if (m.type === "notification") {
          void qc.invalidateQueries({ queryKey: K.notifications });
          void qc.invalidateQueries({ queryKey: K.me });
        } else if (m.type === "price") void qc.invalidateQueries({ queryKey: ["event"], refetchType: "active" });
      };
      ws.onclose = () => {
        if (closed) return;
        retry = Math.min(retry + 1, 6);
        timer = setTimeout(() => void open(), 500 * 2 ** retry);
      };
      ws.onerror = () => ws?.close();
    };
    void open();
    return () => {
      closed = true;
      if (timer) clearTimeout(timer);
      ws?.close();
    };
  }, [authenticated, qc]);
}

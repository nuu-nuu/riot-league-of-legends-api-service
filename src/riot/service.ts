// Domain-level Riot operations: looks up an account's puuid, then rank,
// mastery, live-game status, and recent match KDA for it.
//
// Exposed as a factory (createRiotService) rather than top-level functions
// so tests can construct an isolated instance with its own config and cache
// state instead of sharing module-level singletons across test cases.

import { clusterFor, loadConfig, type AppConfig } from "../config.js";
import { TtlCache } from "../cache.js";
import { riot, RiotApiError } from "./client.js";
import { createDdragonService } from "../ddragon/service.js";

import type {
  RiotAccount,
  RankEntry,
  MasteryEntry,
  SpectatorGame,
  Match,
  LiveGameStatus,
  RecentMatchSummary,
  Champion,
  ChampionData,
  ChampionRotation,
  ChampionRotationData
} from "../types.js";

export function createRiotService(tag: string, region: string, gameName: string) {
  const cluster = clusterFor(region);
  const CONFIG = loadConfig();
  const RIOT_KEY = CONFIG.key;

  const ddragonService = createDdragonService();

  const puuidCache = new TtlCache<string>();
  const rankCache = new TtlCache<RankEntry[]>();
  const masteryCache = new TtlCache<MasteryEntry[]>();
  const masteryTotalCache = new TtlCache<number>();
  const championMasteryCache = new TtlCache<MasteryEntry>();

  async function getPuuid(): Promise<string> {
    const cached = puuidCache.get();
    if (cached) return cached;
    const acc = await riot<RiotAccount>(
      `https://${cluster}.api.riotgames.com/riot/account/v1/accounts/by-riot-id/${encodeURIComponent(gameName)}/${encodeURIComponent(tag)}`,
      RIOT_KEY,
    );
    puuidCache.set(acc.puuid);
    return acc.puuid;
  }

  async function getRank(): Promise<RankEntry[]> {
    const cached = rankCache.get();
    if (cached) return cached;
    const puuid = await getPuuid();
    const data = await riot<RankEntry[]>(
      `https://${region}.api.riotgames.com/lol/league/v4/entries/by-puuid/${puuid}`,
      RIOT_KEY,
    );
    rankCache.set(data);
    return data;
  }

  async function getMastery(count: number): Promise<MasteryEntry[]> {
    const puuid = await getPuuid();
    let data: any;

    if (count == 0) {
      const cached = masteryCache.get();
      if (cached) return cached;
      data = await riot<MasteryEntry[]>(
        `https://${region}.api.riotgames.com/lol/champion-mastery/v4/champion-masteries/by-puuid/${puuid}`,
        RIOT_KEY,
      );
      masteryCache.set(data);
    } else {
      data = await riot<MasteryEntry[]>(
        `https://${region}.api.riotgames.com/lol/champion-mastery/v4/champion-masteries/by-puuid/${puuid}/top?count=${count}`,
        RIOT_KEY,
      );
    }

    return data;
  }

  async function getMasteryByChampion(champId: number): Promise<MasteryEntry[]> {
    const puuid = await getPuuid();
    let data: any;

    const cached = masteryCache.get();
    if (cached) return cached;
    data = await riot<MasteryEntry[]>(
      `https://${region}.api.riotgames.com/lol/champion-mastery/v4/champion-masteries/by-puuid/${puuid}/by-champion/${champId}`,
      RIOT_KEY,
    );

    return data;
  }

  async function getTotalMasteryPoints(): Promise<number> {
    const cached = masteryTotalCache.get();
    if (cached) return cached;

    const puuid = await getPuuid();
    const data = await riot<MasteryEntry[]>(
      `https://${region}.api.riotgames.com/lol/champion-mastery/v4/champion-masteries/by-puuid/${puuid}`,
      RIOT_KEY,
    );

    const total = data.reduce((sum, entry) => sum + entry.championPoints, 0);
    masteryTotalCache.set(total);
    return total;
  }

  async function getChampionIdByName(championName: string): Promise<number> {
    const champions: ChampionData = await ddragonService.getChampionData();
    const normalizedName = championName.trim().toLowerCase();
    const championEntries = Object.values(champions.data ?? {}) as Champion[];

    for (const champion of championEntries) {
      const candidateName = String(champion?.id ?? champion?.name ?? "").toLowerCase();
      if (candidateName === normalizedName) {
        return Number(champion.key ?? 0);
      }
    }

    return 0;
  }

  async function getChampionById(champId: number): Promise<Champion | null> {
    const champions: ChampionData = await ddragonService.getChampionData();
    const championEntries = Object.values(champions.data ?? {}) as Champion[];

    for (const champion of championEntries) {
      const cId = champion.key;
      if (champId === cId) {
        return champion;
      }
    }

    return null;;
  }

  async function getLive(): Promise<LiveGameStatus> {
    // never cached — the whole point is "right now"
    const puuid = await getPuuid();
    try {
      const game = await riot<SpectatorGame>(
        `https://${cluster}.api.riotgames.com/lol/spectator/v5/active-games/by-summoner/${puuid}`,
        RIOT_KEY,
      );
      const me = game.participants.find((p) => p.puuid === puuid);
      return {
        inGame: true,
        mode: game.gameMode,
        championId: me?.championId ?? null,
        startedAt: game.gameStartTime,
      };
    } catch (e) {
      if (e instanceof RiotApiError && e.status === 404) return { inGame: false };
      throw e;
    }
  }

  async function getRecentKda(): Promise<RecentMatchSummary | null> {
    const puuid = await getPuuid();
    const ids = await riot<string[]>(
      `https://${cluster}.api.riotgames.com/lol/match/v5/matches/by-puuid/${puuid}/ids?count=1`,
      RIOT_KEY,
    );
    if (!ids.length) return null;
    const match = await riot<Match>(
      `https://${cluster}.api.riotgames.com/lol/match/v5/matches/${ids[0]}`,
      RIOT_KEY,
    );
    const me = match.info.participants.find((p) => p.puuid === puuid);
    if (!me) return null;
    return {
      championId: me.championId,
      kills: me.kills,
      deaths: me.deaths,
      assists: me.assists,
      win: me.win,
      mode: match.info.gameMode,
    };
  }

  async function champIdArrayToChampArray(champIds: string[]) : Promise<Champion[]> {
    let champions : Champion[] = [];

    champIds.forEach(async (cId, idx) => {
      let result = await getChampionById(Number(cId));

      if (result) {
        champions.push(result);
      }
    });

    return champions;
  }

  async function getChampionRotation(): Promise<ChampionRotation> {
    const data = await riot<ChampionRotationData>(
      `https://${cluster}.api.riotgames.com/lol/platform/v3/champion-rotations`,
      RIOT_KEY,
    );

    let rotation : ChampionRotation = {
      "newplayer": [],
      "sr": []
    };

    rotation["newplayer"] = await champIdArrayToChampArray(data.newplayer);
    rotation["sr"] = await champIdArrayToChampArray(data.sr);


    return rotation;
  }

  return {
    getPuuid,
    getRank,
    getMastery,
    getMasteryByChampion,
    getTotalMasteryPoints,
    getChampionIdByName,
    getLive,
    getRecentKda,
    getChampionRotation,
  };
}

export type RiotService = ReturnType<typeof createRiotService>;

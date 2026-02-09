
import { UnifiedDataPoint, AgentPerformance, InteractionRecord, WrapUpData, BranchData, ReasonBranchData, CallerData, CustomerConversation } from "../types";

const LOCAL_PROXY_URL = '/api/genesys/proxy';
const SL_THRESHOLD_MS = 10000;

/**
 * Frontend helper to call the local Next.js API proxy
 */
async function genesysFetch(path: string, options: RequestInit = {}) {
  const url = `${LOCAL_PROXY_URL}?path=${encodeURIComponent(path)}`;
  
  const res = await fetch(url, {
    ...options,
    headers: {
      'Content-Type': 'application/json',
      ...options.headers
    }
  });

  const data = await res.json().catch(() => ({}));

  if (!res.ok) {
    const errorMsg = data.error || data.message || `Genesys API Error: ${res.status}`;
    const detailMsg = data.details ? ` (${data.details})` : '';
    throw new Error(`${errorMsg}${detailMsg}`);
  }

  return data;
}

const getBaghdadInfo = (date: Date) => {
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Baghdad',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
    hourCycle: 'h23'
  });
  const parts = formatter.formatToParts(date);
  const get = (type: string) => parts.find(p => p.type === type)?.value || '0';
  const hour = parseInt(get('hour'));
  const minute = parseInt(get('minute'));
  const day = get('day');
  const month = get('month');
  const year = get('year');
  return {
    hour,
    minute,
    year, month, day,
    intervalKey: `${year}-${month}-${day} ${hour.toString().padStart(2, '0')}:${minute >= 30 ? '30' : '00'}`
  };
};

export const getQueueIdByName = async (queueName: string) => {
  const data = await genesysFetch(`/api/v2/routing/queues?name=${encodeURIComponent(queueName.trim())}`);
  const queue = data.entities?.find((q: any) => q.name.toLowerCase() === queueName.toLowerCase());
  if (queue) return { queueId: queue.id };
  throw new Error(`Queue '${queueName}' not found in UAE organization.`);
};

export const fetchRealtimeMetrics = async (queueId: string, startDateStr?: string): Promise<{
  history: any[];
  agents: AgentPerformance[];
  wrapUpData: WrapUpData[];
  branchData: BranchData[];
  reasonBranchData: ReasonBranchData[];
  topCallers: CallerData[];
  customerConversations: CustomerConversation[];
}> => {
  const startStr = startDateStr || new Date().toISOString().split('T')[0];
  const dateObj = new Date(startStr);
  
  // Baghdad 09:00 = 06:00 UTC
  const shiftStart = new Date(Date.UTC(dateObj.getUTCFullYear(), dateObj.getUTCMonth(), dateObj.getUTCDate(), 6, 0, 0)); 
  // Baghdad 03:00 +1d = 00:00 UTC +1d
  const shiftEnd = new Date(shiftStart.getTime() + (18 * 60 * 60 * 1000)); 
  const intervalStr = `${shiftStart.toISOString().split('.')[0]}Z/${shiftEnd.toISOString().split('.')[0]}Z`;

  const buckets: Record<string, any> = {};
  
  // Initialize all 36 intervals (18 hours * 2)
  for (let i = 0; i < 36; i++) {
    const time = new Date(shiftStart.getTime() + i * 30 * 60000);
    const { intervalKey } = getBaghdadInfo(time);
    buckets[intervalKey] = { offered: 0, answered: 0, slMet: 0, abandoned: 0, mosSum: 0, mosCount: 0, hSum: 0, hCount: 0, agents: new Set<string>() };
  }

  const agentMap: Record<string, AgentPerformance> = {};
  const wrapUpMap: Record<string, number> = {};
  const branchMap: Record<string, BranchData> = {};
  const reasonBranchMap: Record<string, number> = {};
  const callerMap: Record<string, number> = {};
  const customerConversations: CustomerConversation[] = [];

  const data = await genesysFetch(`/api/v2/analytics/conversations/details/query`, {
    method: 'POST',
    body: JSON.stringify({ 
      interval: intervalStr, 
      paging: { pageSize: 100, pageNumber: 1 }, 
      segmentFilters: [{ type: "and", predicates: [{ type: "dimension", dimension: "queueId", operator: "matches", value: queueId }] }] 
    })
  });

  (data.conversations || []).forEach((conv: any) => {
    const startRaw = new Date(conv.conversationStart);
    const { intervalKey, year, month, day } = getBaghdadInfo(startRaw);
    
    // Only process if it falls within our Baghdad shift buckets
    if (!buckets[intervalKey]) return;
    
    const bucket = buckets[intervalKey];
    bucket.offered += 1;

    const callerAni = conv.participants?.find((p: any) => p.purpose === 'external' || p.purpose === 'customer')?.ani || 'Unknown';
    callerMap[callerAni] = (callerMap[callerAni] || 0) + 1;

    let isAbandoned = true;
    let finalWrapUp = 'Uncoded';

    // Track MOS from media endpoints
    conv.participants?.forEach((p: any) => {
      p.sessions?.forEach((s: any) => {
        if (s.mediaType === 'voice' && s.mediaEndpointStats) {
          s.mediaEndpointStats.forEach((stat: any) => {
            const score = stat.mos || stat.minMos;
            if (score > 0) { bucket.mosSum += score; bucket.mosCount += 1; }
          });
        }
      });
    });

    // Track Agent Activity, SL, and Answered status
    conv.participants?.forEach((p: any) => {
      if ((p.purpose === 'agent' || p.purpose === 'user') && p.userId) {
        bucket.agents.add(p.userId);
        if (!agentMap[p.userId]) {
          agentMap[p.userId] = { userId: p.userId, name: p.participantName || 'Agent', answered: 0, missed: 0, handleTimeMs: 0, firstActivity: startRaw, lastActivity: startRaw };
        }
        const agentRec = agentMap[p.userId];
        agentRec.lastActivity = startRaw > (agentRec.lastActivity || 0) ? startRaw : agentRec.lastActivity;

        p.sessions?.forEach((s: any) => {
          s.segments?.forEach((seg: any) => {
            if (seg.wrapUpCode) {
              finalWrapUp = seg.wrapUpCode;
              wrapUpMap[finalWrapUp] = (wrapUpMap[finalWrapUp] || 0) + 1;
              
              // Extract Branch from wrapup (Assuming format "Branch - Reason")
              const parts = finalWrapUp.split(' - ');
              const branchName = parts.length > 1 ? parts[0] : 'Corporate';
              const reasonName = parts.length > 1 ? parts[1] : parts[0];
              
              const rbKey = `${branchName}||${reasonName}`;
              reasonBranchMap[rbKey] = (reasonBranchMap[rbKey] || 0) + 1;

              if (!branchMap[branchName]) {
                branchMap[branchName] = { name: branchName, offered: 0, answered: 0, abandoned: 0, slPercent: 0 };
              }
            }

            if (['interact', 'talk', 'hold'].includes(seg.segmentType)) {
              isAbandoned = false;
              const ss = new Date(seg.segmentStart), se = seg.segmentEnd ? new Date(seg.segmentEnd) : new Date();
              const dur = se.getTime() - ss.getTime();
              bucket.hSum += dur;
              agentRec.handleTimeMs += dur;
              if (seg.segmentType === 'interact' && (ss.getTime() - startRaw.getTime() <= SL_THRESHOLD_MS)) bucket.slMet += 1;
            }
          });
        });
        agentRec.answered += 1;
      }
    });

    if (!isAbandoned) {
      bucket.answered += 1;
      bucket.hCount += 1;
    } else {
      bucket.abandoned += 1;
    }

    // Customer Recovery Tracking
    customerConversations.push({
      id: conv.conversationId,
      startTime: startRaw,
      ani: callerAni.replace('tel:', ''),
      abandoned: isAbandoned,
      businessDay: `${year}-${month}-${day}`
    });

    // Finalize branch stats for this conversation
    const parts = finalWrapUp.split(' - ');
    const branchName = parts.length > 1 ? parts[0] : 'Corporate';
    if (branchMap[branchName]) {
      const b = branchMap[branchName];
      b.offered += 1;
      if (!isAbandoned) b.answered += 1;
      else b.abandoned += 1;
    }
  });

  const history = Object.keys(buckets).sort().map(k => ({
    timestamp: k, offered: buckets[k].offered, answered: buckets[k].answered, abandoned: buckets[k].abandoned,
    slPercent: buckets[k].offered > 0 ? (buckets[k].slMet / buckets[k].offered) * 100 : null,
    mos: buckets[k].mosCount > 0 ? buckets[k].mosSum / buckets[k].mosCount : null,
    aht: buckets[k].hCount > 0 ? (buckets[k].hSum / 1000) / buckets[k].hCount : null,
    agentsCount: buckets[k].agents.size, conversationsCount: buckets[k].offered
  }));

  // Post-process branch SL
  Object.values(branchMap).forEach(b => {
    b.slPercent = b.offered > 0 ? (b.answered / b.offered) * 100 : 0;
  });

  return { 
    history, 
    agents: Object.values(agentMap),
    wrapUpData: Object.entries(wrapUpMap).map(([name, count]) => ({ name, count })),
    branchData: Object.values(branchMap), 
    reasonBranchData: Object.entries(reasonBranchMap).map(([key, count]) => {
      const [branch, reason] = key.split('||');
      return { branch, reason, count };
    }),
    topCallers: Object.entries(callerMap).map(([number, count]) => ({ number, count })).sort((a, b) => b.count - a.count).slice(0, 10),
    customerConversations
  };
};

export const fetchRecentInteractions = async (queueId: string): Promise<InteractionRecord[]> => {
  const now = new Date();
  const start = new Date(now.getTime() - 60 * 60 * 1000); 
  const interval = `${start.toISOString().split('.')[0]}Z/${now.toISOString().split('.')[0]}Z`;

  const data = await genesysFetch(`/api/v2/analytics/conversations/details/query`, {
    method: 'POST',
    body: JSON.stringify({ 
      interval: interval, 
      paging: { pageSize: 50, pageNumber: 1 },
      segmentFilters: [{ type: "and", predicates: [{ type: "dimension", dimension: "queueId", operator: "matches", value: queueId }] }] 
    })
  });

  return (data.conversations || []).map((conv: any) => ({
    id: conv.conversationId,
    startTime: new Date(conv.conversationStart),
    direction: 'Inbound',
    durationMs: conv.conversationEnd ? new Date(conv.conversationEnd).getTime() - new Date(conv.conversationStart).getTime() : 0
  }));
};

import { if97WaterSteamState } from '../lib/calculations/iapwsIf97';
import { solveRigorousDistillation } from '../lib/calculations/rigorousDistillation';
import { solveFlowsheet, SIM_COMPS, type FlowNodeDef, type FlowEdgeDef } from '../lib/calculations/flowsheetSolver';
import { solvePSV } from '../lib/calculations/psvDesign';

function makeFlows(map: Record<string, number>) {
  const f: Record<string, number> = {};
  for (const k of SIM_COMPS) f[k] = 0;
  for (const [k, v] of Object.entries(map || {})) {
    if (typeof v === 'number' && Number.isFinite(v) && v >= 0) {
      f[k] = v;
    }
  }
  return f as any;
}

function barAToKgcm2g(barA: number): number {
  return barA / 0.980665 - 1.033227;
}

function handleTool(tool: string, args: Record<string, any>) {
  if (tool === 'steam_properties') {
    const tempC = Number(args.tempC ?? 100);
    const pressBarA = Math.max(0.01, Number(args.pressBarA ?? 1.01325));
    const st = if97WaterSteamState(tempC, pressBarA);
    return {
      model: 'STEAM_IF97 (IAPWS-IF97 + Pitzer real-gas departure)',
      input: { tempC, pressBarA },
      phase: st.phase,
      tSatC: Number(st.tSatC.toFixed(3)),
      pSatBarA: Number(st.pSatBarA.toFixed(4)),
      enthalpy_kJ_kg: Number(st.h_kJkg.toFixed(2)),
      entropy_kJ_kgK: Number(st.s_kJkgK.toFixed(4)),
      density_kg_m3: Number(st.rho_kgm3.toFixed(4)),
      cp_kJ_kgK: Number(st.cp_kJkgK.toFixed(4)),
      source_url: 'https://chemplantstudio.com/flowsheet-simulator',
    };
  }

  if (tool === 'solve_distillation') {
    const P_barA = Math.max(0.05, Number(args.topPressBarA ?? 1.01325));
    const P_kG = barAToKgcm2g(P_barA);
    const totalStages = Math.max(4, Math.min(120, Math.round(Number(args.totalStages ?? 20))));
    const feedStage = Math.max(2, Math.min(totalStages - 1, Math.round(Number(args.feedStage ?? Math.floor(totalStages / 2)))));
    const refluxRatio = Math.max(0.1, Number(args.refluxRatio ?? 2.0));
    const distillateMoleFrac = Math.max(0.01, Math.min(0.99, Number(args.distillateMoleFrac ?? 0.5)));
    const thermoModel = String(args.thermoModel ?? 'PR') as any;
    const feedFlows = makeFlows(args.feedFlowsKgH || { Benzene: 5000, Toluene: 5000 });
    const feedTempC = Number(args.feedTempC ?? 90);

    const res = solveRigorousDistillation(
      [{ edgeId: 'f1', streamNo: 'F1', flowsKgH: feedFlows, tempC: feedTempC, pressKgcm2g: P_kG, stage: feedStage }],
      {
        totalStages,
        feedStage,
        topPressKgcm2g: P_kG,
        stageDeltaPKgcm2: Number(args.stageDeltaPBar ?? 0) / 0.980665,
        topSpecType: 'reflux_ratio',
        topSpecValue: refluxRatio,
        splitSpecType: 'd_over_f_mole',
        splitSpecValue: distillateMoleFrac,
        thermoModel,
      }
    );

    const dTot = Object.values(res.distillateFlowsKgH).reduce((a, b) => a + b, 0);
    const bTot = Object.values(res.bottomsFlowsKgH).reduce((a, b) => a + b, 0);
    const distWtPct: Record<string, number> = {};
    const botWtPct: Record<string, number> = {};
    for (const [k, v] of Object.entries(res.distillateFlowsKgH)) {
      if (v > 1e-4 && dTot > 0) distWtPct[k] = Number(((100 * v) / dTot).toFixed(2));
    }
    for (const [k, v] of Object.entries(res.bottomsFlowsKgH)) {
      if (v > 1e-4 && bTot > 0) botWtPct[k] = Number(((100 * v) / bTot).toFixed(2));
    }

    return {
      converged: res.converged,
      thermoModel,
      totalStages,
      feedStage,
      topPressBarA: P_barA,
      refluxRatio,
      topTempC: Number(res.topTempC.toFixed(2)),
      bottomTempC: Number(res.bottomTempC.toFixed(2)),
      distillateTotalKgH: Number(dTot.toFixed(2)),
      bottomsTotalKgH: Number(bTot.toFixed(2)),
      distillateWtPct: distWtPct,
      bottomsWtPct: botWtPct,
      condenserDutyKW: Number(((res.condenserDutyKcalH * 4.184) / 3600).toFixed(2)),
      reboilerDutyKW: Number(((res.reboilerDutyKcalH * 4.184) / 3600).toFixed(2)),
      source_url: 'https://chemplantstudio.com/flowsheet-simulator',
    };
  }

  if (tool === 'solve_flowsheet') {
    const method = String(args.propertyMethod ?? 'PR') as any;
    const rawNodes: any[] = Array.isArray(args.nodes) ? args.nodes : [];
    const rawEdges: any[] = Array.isArray(args.edges) ? args.edges : [];
    const nodes: FlowNodeDef[] = rawNodes.map(n => ({
      id: String(n.id),
      tag: String(n.tag || n.id),
      name: String(n.name || n.tag || n.id),
      unitType: n.unitType,
      params: {
        ...(n.params || {}),
        ...(n.params?.feedFlowsKgH ? { feedFlowsKgH: makeFlows(n.params.feedFlowsKgH) } : {}),
      },
    }));
    const edges: FlowEdgeDef[] = rawEdges.map((e, i) => ({
      id: String(e.id || `e${i + 1}`),
      source: String(e.source),
      target: String(e.target),
      sourcePort: e.sourcePort,
      targetPort: e.targetPort,
      streamNo: String(e.streamNo || `S-${i + 1}`),
    }));

    const sol = solveFlowsheet(nodes, edges, method);
    return {
      converged: (sol as any).converged ?? true,
      iterations: (sol as any).iterations ?? 1,
      propertyMethod: method,
      streams: sol.streams.map(s => ({
        streamNo: s.streamNo,
        tempC: Number(s.tempC.toFixed(2)),
        pressKgcm2g: Number(s.pressKgcm2g.toFixed(3)),
        phase: s.phase,
        vaporFraction: Number((s.exactVaporFraction ?? 0).toFixed(4)),
        totalMassKgH: Number(s.totalMassKgH.toFixed(2)),
        activeFlowsKgH: Object.fromEntries(
          Object.entries(s.flowsKgH).filter(([, v]) => v > 1e-4).map(([k, v]) => [k, Number(v.toFixed(2))])
        ),
      })),
      units: sol.units.map(u => ({
        tag: u.tag,
        unitType: u.unitType,
        heatDutyKW: Number(((u.heatDutyKcalH * 4.184) / 3600).toFixed(2)),
        shaftPowerKW: Number((u.shaftPowerKW ?? 0).toFixed(2)),
        massImbalanceKgH: Number((u.massImbalanceKgH ?? 0).toFixed(4)),
      })),
      source_url: 'https://chemplantstudio.com/flowsheet-simulator',
    };
  }

  if (tool === 'size_psv_api520') {
    const res = solvePSV(
      {
        equipTag: String(args.equipTag ?? 'PSV-101'),
        equipName: String(args.equipName ?? 'Process Relief Valve'),
        scenario: (args.scenario ?? 'blocked_outlet') as any,
        phase: (args.phase ?? 'vapor') as any,
        W_kgh: Math.max(1, Number(args.W_kgh ?? 10000)),
        P_set_barG: Math.max(0.2, Number(args.P_set_barG ?? 10)),
        P_back_barG: Math.max(0, Number(args.P_back_barG ?? 0)),
        overpress_pct: Number(args.overpress_pct ?? 10),
        T_rel_C: Number(args.T_rel_C ?? 100),
        mw: Number(args.mw ?? 28.97),
        k_cpcv: Number(args.k_cpcv ?? 1.4),
        Z_comp: Number(args.Z_comp ?? 0.98),
        rhoL_kgm3: Number(args.rhoL_kgm3 ?? 800),
        valve_type: (args.valve_type ?? 'conventional') as any,
      },
      'rigorous'
    );
    return {
      standard: 'API 520 Part I/II & API 526',
      isCriticalFlow: res.isCritical,
      requiredArea_mm2: Number(res.A_req_mm2.toFixed(2)),
      selectedOrifice: res.selectedOrifice.letter,
      orificeArea_mm2: res.selectedOrifice.area_mm2,
      utilizationPct: Number(((res.A_req_mm2 / Math.max(1e-6, res.selectedOrifice.area_mm2)) * 100).toFixed(1)),
      relievingPressure_barA: Number(res.P1_barA.toFixed(3)),
      source_url: 'https://chemplantstudio.com/equipment-design',
    };
  }

  throw new Error(`Unknown tool: ${tool}`);
}

let raw = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => { raw += chunk; });
process.stdin.on('end', () => {
  try {
    const req = JSON.parse(raw || '{}');
    const data = handleTool(String(req.tool || ''), req.args || {});
    process.stdout.write(JSON.stringify({ ok: true, data }));
  } catch (err: any) {
    process.stdout.write(JSON.stringify({ ok: false, error: err?.message || String(err) }));
    process.exitCode = 1;
  }
});

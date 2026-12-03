import type { AssistantAnswer, RiskEstimate, Geometry, HistoricalContext } from '@vsafe/contracts';

export interface HistoricalPort {
  assess(geometry: Geometry): Promise<HistoricalContext>;
  card(): { available: boolean; version?: string };
}
export type TopicSelection = Pick<AssistantAnswer, 'topic' | 'mode' | 'model' | 'revision'>;
export interface AssistantPort {
  choose(question: string): Promise<TopicSelection>;
  status?(): { state: string; model: string; revision: string };
}
export type ExplanationContext = {
  distance: number;
  duration: number;
  risk: Pick<RiskEstimate, 'level' | 'cause' | 'historical'>;
  demo: boolean;
};
const causes: Record<string, [string, string]> = {
  MODEL_NOT_VALIDATED: ['modelo de riesgo actual sin validar', 'current risk model is unvalidated'],
  LIVE_MODEL_EXPIRED: ['vigencia del modelo agotada', 'current model evidence expired'],
  OUTSIDE_LIVE_MODEL_SCOPE: ['ruta fuera de la zona evaluada', 'route outside the evaluated area'],
  INSUFFICIENT_SAMPLES: ['evidencia vigente insuficiente', 'insufficient current evidence'],
  INSUFFICIENT_COVERAGE: ['cobertura vigente insuficiente', 'insufficient current coverage'],
  ASSESSMENT_EXPIRED: ['evaluación vencida', 'assessment expired'],
  STALE_PROJECTION: ['evidencia desactualizada', 'stale evidence'],
  INFERENCE_FAILED: ['inferencia no disponible', 'inference unavailable'],
  RISK_SERVICE_UNAVAILABLE: ['servicio no disponible', 'service unavailable'],
};

export class ExplainService {
  constructor(
    private readonly model: HistoricalPort,
    private readonly assistant: AssistantPort,
  ) {}

  card() {
    return { ...this.model.card(), assistant: this.assistant.status?.() };
  }

  async explain(
    context: ExplanationContext,
    question: string,
    locale: 'es' | 'en',
  ): Promise<AssistantAnswer> {
    const start = Date.now();
    const selection = await this.assistant.choose(question);
    const es = locale === 'es';
    let answer: string;
    let facts: string[] = [];
    // Route Planning authorized this option before forwarding its context.
    const toolsUsed = ['get_owned_route'];

    switch (selection.topic) {
      case 'EXPLAIN': {
        toolsUsed.push('get_model_evidence');
        const card = this.model.card();
        const h = context.risk.historical;
        const covered =
          card.available &&
          h?.status === 'AVAILABLE' &&
          h.index !== null &&
          h.snapshotAt &&
          h.modelVersion === card.version;
        const cause = context.risk.cause && causes[context.risk.cause]?.[es ? 0 : 1];
        const assessment = es
          ? context.demo
            ? 'Evaluación simulada'
            : 'Evaluación actual'
          : context.demo
            ? 'Simulated assessment'
            : 'Current assessment';
        answer = es
          ? 'El índice describe actividad municipal registrada en el periodo del piloto. La evaluación actual requiere evidencia vigente y validación propia.'
          : 'The index describes recorded municipal activity during the pilot. A current assessment requires recent evidence and its own validation.';
        facts = [
          es
            ? `Recorrido de ${Math.round(context.distance)} m y ${Math.ceil(context.duration / 60)} min.`
            : `Route of ${Math.round(context.distance)} m and ${Math.ceil(context.duration / 60)} min.`,
          `${assessment} · ${context.risk.level}${cause ? ` (${cause})` : ''}.`,
          covered
            ? es
              ? `Índice histórico ${Math.round(h.index! * 100)}/100 con ${Math.round(h.coverage * 100)}% del recorrido cubierto.`
              : `Historical index ${Math.round(h.index! * 100)}/100 with ${Math.round(h.coverage * 100)}% of the route covered.`
            : es
              ? 'Cobertura histórica insuficiente o modelo no disponible.'
              : 'Insufficient historical coverage or unavailable model.',
        ];
        break;
      }
      case 'LIMITS': {
        toolsUsed.push('get_model_evidence');
        const card = this.model.card();
        answer = es
          ? 'El piloto usa registros municipales de San Juan de Miraflores para estudiar actividad histórica. Su alcance se limita al distrito y periodo observados.'
          : 'The pilot uses San Juan de Miraflores municipal records to study historical activity. Its scope is limited to the observed district and period.';
        facts = card.available
          ? [
              es
                ? `Versión ${card.version} ejecutada en ONNX Runtime sobre CPU.`
                : `Version ${card.version} runs on ONNX Runtime over CPU.`,
              es
                ? 'La ficha del modelo muestra la fuente, la prueba con fechas posteriores y las métricas.'
                : 'The model card lists the source, later-date test and metrics.',
            ]
          : [
              es
                ? 'La ficha del modelo no está disponible en este momento.'
                : 'The model card is currently unavailable.',
            ];
        break;
      }
      case 'BLOCKCHAIN':
        toolsUsed.push('get_audit_instructions');
        answer = es
          ? 'Abre Mis reportes y pulsa Comprobar integridad del registro. VSafe compara la huella de la versión con el compromiso guardado por el contrato.'
          : 'Open My reports and select Check record integrity. VSafe compares the version fingerprint with the commitment stored in the contract.';
        facts = [
          es
            ? 'VERIFIED confirma que la huella coincide. El alcance de la prueba es la integridad del registro.'
            : 'VERIFIED confirms the fingerprints match. The check covers record integrity.',
          es
            ? 'Para un anclaje en Sepolia, abre la transacción desde el enlace del reporte.'
            : 'For a Sepolia anchor, open the transaction from the report link.',
        ];
        break;
      default:
        answer = es
          ? 'Puedo explicar tu ruta, los datos del modelo histórico o cómo comprobar la integridad de un reporte.'
          : 'I can explain your route, the historical model data or how to check a report’s integrity.';
    }
    return { ...selection, answer, facts, toolsUsed, elapsedMs: Date.now() - start };
  }
}

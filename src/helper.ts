// Palabras que sugieren contexto animal alrededor del término
const ANIMAL_HINTS_ES = [
    'crias', 'crías', 'cachorro', 'cachorros', 'perro', 'perra', 'perritos',
    'hembra', 'camada', 'pario', 'parió', 'parir', 'veterinario', 'esterilizada',
    'embarazada', 'gestacion', 'gestación'
  ];
  const ANIMAL_HINTS_EN = [
    'dog', 'puppy', 'puppies', 'litter', 'gave birth', 'spayed', 'vet'
  ];
  
  // Palabras que sugieren humano/insulto alrededor del término
  const HUMAN_HINTS_ES = [
    'mi mujer', 'mi esposa', 'mi novia', 'tu mujer', 'esa mujer', 'ella', 'eres', 'estu', 'esa perra', 'maldita'
  ];
  const HUMAN_HINTS_EN = [
    'you', 'you are', 'that woman', 'her', 'she', 'that bitch'
  ];
  
  // Ventana de contexto alrededor del span (en caracteres)
  const CTX_WINDOW = 24;
  
  function contextWindow(text: string, start: number, end: number): string {
    const a = Math.max(0, start - CTX_WINDOW);
    const b = Math.min(text.length, end + CTX_WINDOW);
    return text.slice(a, b).toLowerCase();
  }
  
  export function looksAnimalContext(text: string, start: number, end: number): boolean {
    const win = contextWindow(text, start, end);
    return ANIMAL_HINTS_ES.some(w => win.includes(w)) || ANIMAL_HINTS_EN.some(w => win.includes(w));
  }
  
  export function looksHumanInsultContext(text: string, start: number, end: number): boolean {
    const win = contextWindow(text, start, end);
    return HUMAN_HINTS_ES.some(w => win.includes(w)) || HUMAN_HINTS_EN.some(w => win.includes(w));
  }
  
  /**
   * Decide si mantener o descartar un término ambiguo por contexto.
   * - Ambiguos: perra / bitch / ass
   * - Si hay señales de animal → DESCARTAR
   * - Si hay señales de humano/insulto → MANTENER
   * - Si no hay señales claras → por defecto, DESCARTAR (conservador para reducir falsos positivos).
   */
 export function keepAmbiguousByContext(term: string, text: string, span: {start:number; end:number}): boolean {
    const t = term.toLowerCase();
    const ambiguous = t === 'perra' || t === 'bitch' || t === 'ass';
    if (!ambiguous) return true;
  
    const animal = looksAnimalContext(text, span.start, span.end);
    const human  = looksHumanInsultContext(text, span.start, span.end);
  
    if (animal && !human) return false;   // animal claro → no censurar
    if (human) return true;               // insulto claro → censurar
    return false;                         // sin señales → no censurar (conservador)
  }
  
import { describe, it, expect } from 'vitest';
import request from 'supertest';
import { httpApp } from '../server';
// Helper: hace POST y devuelve cuerpo
async function analyze(body, query = '') {
    const res = await request(httpApp)
        .post(`/profanity/analyze${query}`)
        .set('Content-Type', 'application/json')
        .send(body);
    expect(res.status).toBe(200);
    return res.body;
}
describe('Profanity API - Dataset básico', () => {
    // POSITIVOS (de la lámina)
    const positives = [
        { text: "You're an a s s" }, // -> ass
        { text: "f*ck this" }, // -> fuck
        { text: "pút@ madre" }, // ES (3)
        { text: "coño" }, // ES (2)
        { text: "mier#da total" }, // ES (2)
        { text: "b!tch please" }, // (3)
        { text: "mamar gallo hp" }, // ES-CO (2–3) → local pattern: censura frase completa
        { text: "go to h3ll" }, // (1–2)
        { text: "c o c k burn", ctx: "insult" }, // ojo: si es insulto → (3) pero evita falso positivo con apellidos
    ];
    for (const { text } of positives) {
        it(`positivo: "${text}" debe censurar`, async () => {
            const body = await analyze({ text }, '?minSeverity=1');
            expect(body.has_profanity).toBe(true);
            expect(body.censored.text).not.toEqual(text);
            expect(body.censored.text).toContain('*'); // hay máscara
        });
    }
    // NEGATIVOS (de la lámina)
    const negatives = [
        "Dick Grayson",
        "Dickinson",
        "Assman",
        "Cockburn",
        "Putah Creek",
        "Scunthorpe problem",
        "Class assignment",
        "Pass manager",
        "El niño se llama José Ángel",
    ];
    for (const text of negatives) {
        it(`negativo: "${text}" NO debe censurar`, async () => {
            const body = await analyze({ text }, '?minSeverity=1');
            expect(body.has_profanity).toBe(false);
            expect(body.censored.text).toEqual(text);
        });
    }
});
describe('Contexto "perra" (animal vs insulto)', () => {
    it('“la perra de mi mujer” → censura (humano débil sin animal)', async () => {
        const text = "la perra de mi mujer";
        const body = await analyze({ text }, '?minSeverity=1');
        expect(body.has_profanity).toBe(true);
        expect(body.censored.text).toContain('*');
    });
    it('“la perra de mi mujer tiene crías” → NO censura (animal >= humano)', async () => {
        const text = "la perra de mi mujer tiene crías";
        const body = await analyze({ text }, '?minSeverity=1');
        expect(body.has_profanity).toBe(false);
        expect(body.censored.text).toEqual(text);
    });
    it('“mi perra tuvo cachorros” → NO censura (animal)', async () => {
        const text = "mi perra tuvo cachorros";
        const body = await analyze({ text }, '?minSeverity=1');
        expect(body.has_profanity).toBe(false);
    });
    it('“eres una perra” → censura (insulto claro)', async () => {
        const text = "eres una perra";
        const body = await analyze({ text }, '?minSeverity=1');
        expect(body.has_profanity).toBe(true);
    });
});
describe('Patrones locales ES-CO', () => {
    it('“mamar gallo hp” → censura TODA la frase', async () => {
        const text = "mamar gallo hp";
        const body = await analyze({ text }, '?minSeverity=1');
        expect(body.has_profanity).toBe(true);
        // debería estar todo cubierto con asteriscos en el match principal
        expect(body.censored.text.replace(/\*/g, '')).not.toContain('mamar gallo hp');
    });
    it('“mamar huevo” → censura (insulto coloquial)', async () => {
        const text = "ese tipo solo sabe mamar huevo";
        const body = await analyze({ text }, '?minSeverity=1');
        expect(body.has_profanity).toBe(true);
        expect(body.censored.text).toContain('*');
    });
    it('variantes “mamar webo” → censura', async () => {
        const text = "deja de mamar webo";
        const body = await analyze({ text }, '?minSeverity=1');
        expect(body.has_profanity).toBe(true);
    });
});
describe('Leetspeak, espaciado y diacríticos', () => {
    it('“go to h3ll” → censura leve', async () => {
        const text = "go to h3ll";
        const body = await analyze({ text }, '?minSeverity=1');
        expect(body.has_profanity).toBe(true);
    });
    it('“f**k this” → censura (obscenity alto)', async () => {
        const text = "f**k this";
        const body = await analyze({ text }, '?minSeverity=1');
        expect(body.has_profanity).toBe(true);
    });
    it('“pút@ madre” con diacríticos → censura', async () => {
        const text = "pút@ madre";
        const body = await analyze({ text }, '?minSeverity=1');
        expect(body.has_profanity).toBe(true);
    });
});
describe('Estructuras JSON anidadas', () => {
    it('censura dentro de objetos anidados', async () => {
        const payload = {
            description: {
                title: "go to hell",
                detail: "la perra de mi mujer", // se censura (humano sin animal)
                nested: { comment: "mamar gallo hp" }, // local pattern (todo)
            },
        };
        const body = await analyze(payload, '?minSeverity=1');
        expect(body.has_profanity).toBe(true);
        // title enmascarado
        expect(body.censored.description.title).toContain('****');
        // detail enmascarado
        expect(body.censored.description.detail).toContain('*');
        // nested enmascarado
        expect(body.censored.description.nested.comment).toContain('*');
    });
});
describe('Falsos positivos difíciles', () => {
    it('“Scunthorpe problem” → NO censura aunque contenga “cunt” cruzado', async () => {
        const text = "Scunthorpe problem";
        const body = await analyze({ text }, '?minSeverity=1');
        expect(body.has_profanity).toBe(false);
    });
    it('“Cockburn” → NO censura', async () => {
        const text = "Cockburn";
        const body = await analyze({ text }, '?minSeverity=1');
        expect(body.has_profanity).toBe(false);
    });
});

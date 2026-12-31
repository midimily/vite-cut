export class Halt extends Error {
  constructor(code) { super(code); this.code=code; }
}
export const requireThat=(ok,code)=>{ if (!ok) throw new Halt(code); };

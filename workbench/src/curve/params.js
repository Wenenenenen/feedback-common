export const CURVE_PARAMS = {
  IEC_SI: { name: 'IEC 标准反时限 (SI)', A: 0.14, p: 0.02, B: 0 },
  IEC_VI: { name: 'IEC 非常反时限 (VI)', A: 13.5, p: 1.0, B: 0 },
  IEC_EI: { name: 'IEC 极端反时限 (EI)', A: 80.0, p: 2.0, B: 0 },
  IEEE_MI: { name: 'IEEE 中等反时限 (MI)', A: 0.0515, p: 0.02, B: 0.114 },
  IEEE_VI: { name: 'IEEE 非常反时限 (VI)', A: 19.61, p: 2.0, B: 0.491 },
};

export const INST_TRIP_SEC = 0.035;

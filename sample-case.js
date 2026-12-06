/* Completed copy of samples/turn-gauge-cases.zip::basic_battle.json.
 * The zip file's JSON is truncated (missing its final closing brace); this is
 * the same content with the structure closed so the engine can load it. */
window.TG_SAMPLE_CASE = {
  track_length: 10000,
  max_steps: 15,
  characters: [
    { id: 'A_runner', base_speed: 134, default_skill: { name: 'slash', effects: [] } },
    {
      id: 'B_support', base_speed: 120,
      default_skill: { name: 'cheer', effects: [{ type: 'advance', target: 'C_mage', bp: 2500 }] },
    },
    { id: 'C_mage', base_speed: 100, default_skill: { name: 'bolt', effects: [] } },
    {
      id: 'D_boss', base_speed: 110,
      default_skill: {
        name: 'frost',
        effects: [{ type: 'add_buff', target: 'A_runner', buff_id: 'ice1', kind: 'freeze', value: 1, turns: 1 }],
      },
    },
  ],
  script_actions: [
    {
      turn_index: 1, actor_id: 'A_runner',
      skill: {
        name: 'haste_self',
        effects: [{ type: 'add_buff', target: 'A_runner', buff_id: 'spd_up', kind: 'speed_pct', value: 2000, turns: 1 }],
      },
    },
  ],
  interrupts: [
    {
      after_step: 2, actor_id: 'B_support',
      skill: {
        name: 'ult_push',
        effects: [
          { type: 'delay', target: 'D_boss', bp: 3000 },
          {
            type: 'trigger_followup', actor: 'C_mage',
            skill: { name: 'chain_spark', effects: [] },
          },
        ],
      },
    },
  ],
};

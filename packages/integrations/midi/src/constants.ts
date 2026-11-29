/** Prefix for MIDI topic and request names, shared by both connection kinds. */
export const TOPIC_PREFIX = "midi";

/** The connection kind that listens to a MIDI input port and publishes events. */
export const INPUT_INTEGRATION = "midi-input";
export type InputIntegration = typeof INPUT_INTEGRATION;

/** The connection kind that owns a MIDI output port and executes send requests. */
export const OUTPUT_INTEGRATION = "midi-output";
export type OutputIntegration = typeof OUTPUT_INTEGRATION;

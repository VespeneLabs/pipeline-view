import type { NodeModel } from '@pipeline-view/core';

/** The letters and loop number that an instrument bubble draws, for example "PT-101". */
export const bubbleTag = (data: NodeModel['data']) =>
  [data?.letters, data?.loop].filter((v) => v !== undefined && v !== '').join('-');

/** A node's tag: its label, or what its instrument bubble shows. Empty without either. */
export const tagOf = (n: Pick<NodeModel, 'label' | 'data'>) => n.label?.trim() || bubbleTag(n.data);

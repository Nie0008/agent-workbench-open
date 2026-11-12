export const PROJECT_TYPES = {
  development: { label: '研发', stages: ['需求梳理', '方案设计', '研发实现', '测试联调', '部署上线', '运行迭代'] },
  operations: { label: '运营', stages: ['目标策划', '准备搭建', '执行推广', '监测优化', '复盘总结'] },
  content: { label: '内容', stages: ['选题策划', '内容制作', '审校完善', '发布传播', '效果复盘'] },
  general: { label: '通用', stages: ['目标准备', '进行中', '检查验收', '收尾复盘'] },
} as const;

export type ProjectType = keyof typeof PROJECT_TYPES;
export type StageState = { mode: 'auto' | 'fixed'; fixed: string | null; parallel?: string[]; history: { stage: string; at: string; source?: 'manual' | 'ai' }[] };
export type BoardVersion = { id: string; name: string; archived: boolean; stage: StageState };
export type BoardConfig = { type: ProjectType | null; stages: string[]; stage: StageState; versions: BoardVersion[]; focusVersionId: string | null };

export const emptyStage = (): StageState => ({ mode: 'auto', fixed: null, parallel: [], history: [] });
export const emptyConfig = (): BoardConfig => ({ type: null, stages: [], stage: emptyStage(), versions: [], focusVersionId: null });

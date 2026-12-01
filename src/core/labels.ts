import type { SensitiveCropKind, ObstacleKind } from './types';

export const CROP_LABELS: Record<SensitiveCropKind, string> = {
  mulberry: '桑树（桑叶）',
  rice: '水稻',
  vegetable: '蔬菜',
  tea: '茶树',
  orchard: '果园',
  aquaculture: '水产养殖',
  other: '其他敏感作物',
};

export const OBSTACLE_LABELS: Record<ObstacleKind, string> = {
  tree: '树木',
  building: '建筑',
  pole: '电线杆',
  shelter: '棚屋',
  other: '其他障碍',
};

export const NOZZLE_TYPE_LABELS: Record<string, string> = {
  pressure: '压力扇形',
  centrifugal: '离心雾化',
  'air-assisted': '风送',
};

export const WIND_DIR_LABELS = ['北', '东北', '东', '东南', '南', '西南', '西', '西北'];

export function windDirText(deg: number): string {
  const i = Math.round(((deg % 360) + 360) % 360 / 45) % 8;
  return WIND_DIR_LABELS[i];
}

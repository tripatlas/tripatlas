import { useContext, type Context } from 'react';
import { UNSAFE_LocationContext } from 'react-router-dom';
import type { OriginLocation } from '../lib/navigation.js';

/** 读取可选路由 location；页面在无 Router 的组件单测中挂载时返回 null 而不抛错。 */
export function useOptionalLocation(): OriginLocation | null {
  const context = useContext(
    UNSAFE_LocationContext as unknown as Context<{ location?: OriginLocation } | null>,
  );
  const location = context?.location;
  if (!location) return null;
  return location;
}

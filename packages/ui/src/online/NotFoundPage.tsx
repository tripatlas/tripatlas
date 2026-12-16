/**
 * 404 页面。
 */

import Button from '@mui/material/Button';
import { Link } from 'react-router-dom';

/** 404 页面。 */
export function NotFoundPage(): JSX.Element {
  return (
    <div
      style={{
        minHeight: '60vh',
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        justifyContent: 'center',
        gap: 12,
        padding: 20,
        textAlign: 'center',
      }}
    >
      <div style={{ fontSize: 40 }}>🧭</div>
      <h2 style={{ margin: 0 }}>页面不存在</h2>
      <p className="ta-muted ta-small" style={{ margin: 0, maxWidth: 420 }}>
        你访问的地址不存在，或已被撤销（分享链接撤销后立即失效）。
      </p>
      <Button variant="contained" component={Link} to="/plans">
        回到我的计划
      </Button>
    </div>
  );
}

export default NotFoundPage;

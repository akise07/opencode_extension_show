/**
 * 扩展入口：连接 OpenChamber host，并把面板挂到 #root。
 */
import { connectHost } from '@openchamber/sdk';
import { mountApp } from './app.ts';

const host = connectHost();
const root = document.getElementById('root');
if (root) mountApp(host, root);

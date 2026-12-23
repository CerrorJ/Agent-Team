import { rm } from 'node:fs/promises'

// tsc 和 esbuild 都不会删除旧输出。源码删掉的模块若残留在目录里，会混进产物，
// 使同一提交在不同设备上得到不同摘要，因此每次构建都从空目录开始。
await rm('dist-kernel', { recursive: true, force: true })

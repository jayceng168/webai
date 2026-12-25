import {db} from './community.js';
const name=process.argv[2]?.trim().normalize('NFKC').toLowerCase();
if(!name||!db.prepare('UPDATE users SET admin=1 WHERE login=?').run(name).changes){console.error('请先注册账号，再执行 npm run admin -- 用户名');process.exitCode=1}else console.log('已将指定账号设为管理员，刷新网页即可生效。');
db.close();

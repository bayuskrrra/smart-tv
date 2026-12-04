import { Router } from 'express';
import {
  getConfig,
  updateSettings,
  addMenu,
  editMenu,
  removeMenu,
  resetConfig,
  getSessions,
  terminateSession,
} from '../controllers/chatbot.controller.js';
import { authenticate, authorize } from '../middleware/auth.js';

const router = Router();

router.use(authenticate, authorize('ADMIN'));

router.get('/config', getConfig);
router.put('/settings', updateSettings);
router.post('/menus', addMenu);
router.put('/menus/:id', editMenu);
router.delete('/menus/:id', removeMenu);
router.post('/reset', resetConfig);
router.get('/sessions', getSessions);
router.delete('/sessions/:id', terminateSession);

export default router;

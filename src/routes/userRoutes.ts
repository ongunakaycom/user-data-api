import { Router } from 'express';
import { 
  getUserById, 
  createUser, 
  updateUser, 
  deleteUser, 
  getAllUsers 
} from '../controllers/userController';
import { validateUserId, validateCreateUser, validateUpdateUser } from '../middleware/validation';

const router: Router = Router();

router.get('/', getAllUsers);
router.get('/:id', validateUserId, getUserById);
router.post('/', validateCreateUser, createUser);
router.put('/:id', validateUserId, validateUpdateUser, updateUser);
router.delete('/:id', validateUserId, deleteUser);

export default router;

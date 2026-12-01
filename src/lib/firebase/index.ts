// Firebase exports
export { auth, db } from './config';
export {
    // Campaign CRUD
    getCampaign,
    createCampaign,
    updateCampaign,
    deleteCampaign,
    listAllCampaigns,
    markCampaignOpened,
    setCampaignPosition,
    // Locking
    acquireLock,
    releaseLock,
    refreshLock,
    // User
    initializeUserDocument,
    // Global Settings
    getGlobalSettings,
    updateGlobalSettings,
    initializeGlobalSettings,
} from './firestore';

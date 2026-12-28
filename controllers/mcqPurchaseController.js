import McqPurchaseRequest from '../models/McqPurchaseRequest.js';
import { grantMcqSubjectAccess, grantAbhyasSubjectAccess, grantMcqTestAccess } from '../utils/purchaseFulfillment.js';
import User from '../models/User.js';
import McqTest from '../models/McqTest.js';
import McqQuestion from '../models/McqQuestion.js';
import McqSubjectPricing from '../models/McqSubjectPricing.js';

const isAdminEmail = (email) => {
  return [process.env.ADMIN_EMAIL, process.env.ADMIN_EMAIL1, process.env.ADMIN_EMAIL2]
    .filter(Boolean)
    .map(e => e.toLowerCase())
    .includes((email || '').toLowerCase());
};

// MCQ purchase requests the admin verifies. New ones are created by paymentController.js once a Razorpay
// payment is confirmed (paymentMethod 'razorpay'); older ones came from the manual UPI-screenshot flow.

// Retrieve purchase requests for the logged-in student
export const getStudentMcqPurchaseRequests = async (req, res) => {
  try {
    const requests = await McqPurchaseRequest.find({ userId: req.userId })
      .select('-screenshotData')
      .sort({ createdAt: -1 });
    res.json(requests);
  } catch (err) {
    console.error('Error fetching student MCQ purchase requests:', err);
    res.status(500).json({ error: 'Server error retrieving purchase requests' });
  }
};

// Retrieve all MCQ purchase requests for admin
export const getAdminMcqPurchaseRequests = async (req, res) => {
  try {
    const user = await User.findById(req.userId);
    if (!user || !isAdminEmail(user.email)) {
      return res.status(403).json({ error: 'Access denied: Admin only' });
    }

    const requests = await McqPurchaseRequest.find({})
      .select('-screenshotData')
      .sort({ createdAt: -1 });
    res.json(requests);
  } catch (err) {
    console.error('Error fetching admin MCQ purchase requests:', err);
    res.status(500).json({ error: 'Server error retrieving purchase requests' });
  }
};

// Serve the payment screenshot stored in MongoDB (admin, or the student who submitted it)
export const getMcqPurchaseRequestScreenshot = async (req, res) => {
  const { id } = req.params;

  try {
    const request = await McqPurchaseRequest.findById(id).select('userId screenshotData screenshotContentType');
    if (!request) {
      return res.status(404).json({ error: 'Purchase request not found' });
    }

    const requester = await User.findById(req.userId);
    if (!requester) {
      return res.status(404).json({ error: 'User not found' });
    }
    if (!isAdminEmail(requester.email) && request.userId.toString() !== req.userId) {
      return res.status(403).json({ error: 'Access denied' });
    }

    if (!request.screenshotData) {
      return res.status(404).json({ error: 'No screenshot stored for this request' });
    }

    res.set('Content-Type', request.screenshotContentType || 'image/jpeg');
    res.send(request.screenshotData);
  } catch (err) {
    console.error('Error serving MCQ purchase request screenshot:', err);
    res.status(500).json({ error: 'Server error retrieving screenshot' });
  }
};

// Approve a purchase request (Admin only) - grants access via User.purchasedMcqTests
export const approveMcqPurchaseRequest = async (req, res) => {
  const { id } = req.params;

  try {
    const adminUser = await User.findById(req.userId);
    if (!adminUser || !isAdminEmail(adminUser.email)) {
      return res.status(403).json({ error: 'Access denied: Admin only' });
    }

    const request = await McqPurchaseRequest.findById(id);
    if (!request) {
      return res.status(404).json({ error: 'Purchase request not found' });
    }

    if (request.status !== 'pending') {
      return res.status(400).json({ error: `Request has already been processed (Status: ${request.status})` });
    }

    const targetUser = await User.findById(request.userId);
    if (!targetUser) {
      return res.status(404).json({ error: 'Student user not found' });
    }

    if (request.purchaseType === 'subject' && request.product === 'practice') {
      await grantAbhyasSubjectAccess(targetUser._id, request.subject);
    } else if (request.purchaseType === 'subject') {
      await grantMcqSubjectAccess(targetUser._id, request.subject);
    } else {
      await grantMcqTestAccess(targetUser._id, request.mcqTestObjectId);
    }

    request.status = 'approved';
    await request.save();

    res.json({
      message: request.purchaseType === 'subject'
        ? 'Purchase request approved successfully! Full subject access granted to student.'
        : 'Purchase request approved successfully! Test added to student profile.',
      request
    });
  } catch (err) {
    console.error('Error approving MCQ purchase request:', err);
    res.status(500).json({ error: 'Server error approving purchase request' });
  }
};

// Reject a purchase request (Admin only)
export const rejectMcqPurchaseRequest = async (req, res) => {
  const { id } = req.params;

  try {
    const adminUser = await User.findById(req.userId);
    if (!adminUser || !isAdminEmail(adminUser.email)) {
      return res.status(403).json({ error: 'Access denied: Admin only' });
    }

    const request = await McqPurchaseRequest.findById(id);
    if (!request) {
      return res.status(404).json({ error: 'Purchase request not found' });
    }

    if (request.status !== 'pending') {
      return res.status(400).json({ error: `Request has already been processed (Status: ${request.status})` });
    }

    request.status = 'rejected';
    request.rejectedAt = new Date();
    await request.save();

    res.json({
      message: 'Purchase request rejected successfully.',
      request
    });
  } catch (err) {
    console.error('Error rejecting MCQ purchase request:', err);
    res.status(500).json({ error: 'Server error rejecting purchase request' });
  }
};

// Track Telegram notification clicks (limit to twice per student purchase request)
export const trackMcqTelegramNotification = async (req, res) => {
  const { id } = req.params;

  try {
    const request = await McqPurchaseRequest.findById(id);
    if (!request) {
      return res.status(404).json({ error: 'Purchase request not found' });
    }

    if (request.userId.toString() !== req.userId) {
      return res.status(403).json({ error: 'Access denied: You do not own this purchase request' });
    }

    if (request.telegramNotificationCount >= 2) {
      return res.status(400).json({ error: 'Notification limit reached' });
    }

    request.telegramNotificationCount = (request.telegramNotificationCount || 0) + 1;
    await request.save();

    res.json({
      success: true,
      telegramNotificationCount: request.telegramNotificationCount,
      request
    });
  } catch (err) {
    console.error('Error tracking MCQ telegram notification:', err);
    res.status(500).json({ error: 'Server error tracking telegram notification' });
  }
};

// Every MCQ subject - one with tests (Kasauti) or a question bank (Abhyas) - with both prices, if set.
// Abhyas and Kasauti are bought separately.
export const getSubjectPricingAdmin = async (req, res) => {
  try {
    const adminUser = await User.findById(req.userId);
    if (!adminUser || !isAdminEmail(adminUser.email)) {
      return res.status(403).json({ error: 'Access denied: Admin only' });
    }

    const [testSubjects, bankSubjects, pricingDocs] = await Promise.all([
      McqTest.distinct('subject'),
      McqQuestion.distinct('subject', { bank: true, isActive: { $ne: false } }),
      McqSubjectPricing.find({})
    ]);
    const pricingBySubject = new Map(pricingDocs.map(p => [p.subject, p]));
    const testSet = new Set(testSubjects);
    const bankSet = new Set(bankSubjects);
    const subjects = [...new Set([...testSubjects, ...bankSubjects])].filter(Boolean).sort().map(subject => {
      const p = pricingBySubject.get(subject);
      return {
        subject,
        hasTests: testSet.has(subject),
        hasBank: bankSet.has(subject),
        price: p?.price ?? 999,
        discountedPrice: p?.discountedPrice ?? 0,
        useDiscount: p?.useDiscount ?? false,
        isFree: p?.isFree ?? false,
        previewCount: p?.previewCount ?? 0,
        configured: !!p,
        abhyas: {
          price: p?.abhyas?.price ?? 500,
          discountedPrice: p?.abhyas?.discountedPrice ?? 0,
          useDiscount: p?.abhyas?.useDiscount ?? false,
          isFree: p?.abhyas?.isFree ?? false,
          configured: !!p?.abhyas
        }
      };
    });

    res.json({ subjects });
  } catch (err) {
    console.error('Error listing MCQ subject pricing:', err);
    res.status(500).json({ error: 'Server error listing subject pricing' });
  }
};

// Create or update a subject's price (Admin only). body.product: 'practice' sets the Abhyas price and its
// free sample; anything else sets the Kasauti price (the fields every earlier version of this page sent).
export const upsertSubjectPricing = async (req, res) => {
  try {
    const adminUser = await User.findById(req.userId);
    if (!adminUser || !isAdminEmail(adminUser.email)) {
      return res.status(403).json({ error: 'Access denied: Admin only' });
    }

    const { subject } = req.params;
    const { price, discountedPrice, useDiscount, isFree, previewCount } = req.body;
    if (price === undefined || price === null || isNaN(Number(price))) {
      return res.status(400).json({ error: 'A valid price is required' });
    }

    const abhyas = req.body.product === 'practice';
    const key = (k) => (abhyas ? `abhyas.${k}` : k);
    const set = { [key('price')]: Number(price), [key('discountedPrice')]: Number(discountedPrice) || 0, [key('useDiscount')]: !!useDiscount };
    if (typeof isFree === 'boolean') set[key('isFree')] = isFree;
    if (previewCount !== undefined && Number.isFinite(Number(previewCount))) set.previewCount = Math.max(0, Math.min(50, Math.round(Number(previewCount))));
    const pricing = await McqSubjectPricing.findOneAndUpdate({ subject }, { $set: set }, { new: true, upsert: true });

    res.json({ pricing });
  } catch (err) {
    console.error('Error updating MCQ subject pricing:', err);
    res.status(500).json({ error: 'Server error updating subject pricing' });
  }
};

// Highlight a purchase request (Admin only)
export const highlightMcqPurchaseRequest = async (req, res) => {
  const { id } = req.params;
  const { highlight } = req.body;

  if (!['none', 'red', 'yellow'].includes(highlight)) {
    return res.status(400).json({ error: 'Invalid highlight color value. Must be none, red, or yellow.' });
  }

  try {
    const adminUser = await User.findById(req.userId);
    if (!adminUser || !isAdminEmail(adminUser.email)) {
      return res.status(403).json({ error: 'Access denied: Admin only' });
    }

    const request = await McqPurchaseRequest.findById(id);
    if (!request) {
      return res.status(404).json({ error: 'Purchase request not found' });
    }

    request.highlight = highlight;
    await request.save();

    res.json({
      message: `Purchase request highlight updated to ${highlight} successfully.`,
      request
    });
  } catch (err) {
    console.error('Error highlighting MCQ purchase request:', err);
    res.status(500).json({ error: 'Server error highlighting purchase request' });
  }
};

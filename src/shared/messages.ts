type LangMap = { ar: string; en: string };

const MESSAGES: Record<string, LangMap> = {
  // Generic
  VALIDATION_ERROR: { ar: 'خطأ في البيانات المدخلة', en: 'Validation error' },
  INTERNAL_ERROR: { ar: 'خطأ داخلي في الخادم', en: 'Internal server error' },
  NOT_FOUND: { ar: 'العنصر غير موجود', en: 'Not found' },
  CONFLICT: { ar: 'تعارض في البيانات', en: 'Conflict' },
  UNAUTHORIZED: { ar: 'غير مصرح لك', en: 'Unauthorized' },
  FORBIDDEN: { ar: 'ليس لديك صلاحية', en: 'Forbidden' },
  RATE_LIMITED: { ar: 'تجاوزت الحد المسموح به', en: 'Rate limit exceeded' },
  UNSUPPORTED_MEDIA_TYPE: { ar: 'نوع المحتوى غير مدعوم', en: 'Unsupported Content-Type' },
  MAINTENANCE: { ar: 'الخدمة في وضع الصيانة', en: 'Service is under maintenance' },
  APP_UPDATE_REQUIRED: { ar: 'يرجى تحديث التطبيق', en: 'Please update the app' },

  // Auth
  EMAIL_TAKEN: { ar: 'البريد الإلكتروني مستخدم بالفعل', en: 'Email already taken' },
  EMAIL_NOT_VERIFIED: { ar: 'يرجى تأكيد بريدك الإلكتروني أولاً', en: 'Email not verified' },
  INVALID_CREDENTIALS: { ar: 'بيانات الدخول غير صحيحة', en: 'Invalid credentials' },
  ACCOUNT_LOCKED: { ar: 'الحساب مقفل مؤقتاً بسبب محاولات متعددة', en: 'Account temporarily locked' },
  ACCOUNT_SUSPENDED: { ar: 'الحساب موقوف', en: 'Account suspended' },
  ACCOUNT_BANNED: { ar: 'الحساب محظور', en: 'Account banned' },
  OTP_EXPIRED: { ar: 'انتهت صلاحية رمز التحقق', en: 'OTP has expired' },
  OTP_INVALID: { ar: 'رمز التحقق غير صحيح', en: 'Invalid OTP code' },
  OTP_ATTEMPTS_EXCEEDED: { ar: 'تجاوزت عدد المحاولات المسموح بها', en: 'OTP attempts exceeded' },
  OTP_COOLDOWN: { ar: 'يرجى الانتظار قبل إعادة الإرسال', en: 'Please wait before resending' },
  OTP_CHANNEL_DISABLED: { ar: 'قناة التحقق هذه غير متاحة', en: 'OTP channel is disabled' },
  INVALID_REFRESH: { ar: 'رمز التحديث غير صالح', en: 'Invalid refresh token' },
  SESSION_REVOKED: { ar: 'انتهت جلسة العمل', en: 'Session has been revoked' },
  REFRESH_REUSED: { ar: 'تم اكتشاف إعادة استخدام رمز التحديث', en: 'Refresh token reuse detected' },
  INVALID_PROVIDER: { ar: 'مزود الهوية غير مدعوم', en: 'Unsupported identity provider' },
  SOCIAL_TOKEN_INVALID: { ar: 'رمز المصادقة الاجتماعية غير صالح', en: 'Invalid social auth token' },
  WEAK_PASSWORD: { ar: 'كلمة المرور ضعيفة (8 أحرف على الأقل، حرف ورقم)', en: 'Password too weak (min 8 chars, letter + digit)' },
  PHONE_FLAG_DISABLED: { ar: 'التحقق عبر الهاتف غير متاح حالياً', en: 'Phone verification is not available' },
  SESSION_NOT_FOUND: { ar: 'الجلسة غير موجودة', en: 'Session not found' },
  SAME_EMAIL: { ar: 'البريد الإلكتروني الجديد مطابق للحالي', en: 'New email is the same as current' },
  SAME_PASSWORD: { ar: 'كلمة المرور الجديدة مطابقة للحالية', en: 'New password is the same as current' },
  WRONG_PASSWORD: { ar: 'كلمة المرور الحالية غير صحيحة', en: 'Current password is incorrect' },
  INVALID_PHONE: { ar: 'رقم الهاتف غير صالح', en: 'Invalid phone number' },
  TOKEN_EXPIRED: { ar: 'انتهت صلاحية الرمز', en: 'Token has expired' },

  // Admin
  ADMIN_NOT_FOUND: { ar: 'المشرف غير موجود', en: 'Admin not found' },
  ADMIN_INACTIVE: { ar: 'حساب المشرف غير نشط', en: 'Admin account is inactive' },
  ADMIN_IP_BLOCKED: { ar: 'عنوان IP غير مسموح به', en: 'IP address not allowed' },
  TOTP_INVALID: { ar: 'رمز المصادقة الثنائية غير صحيح', en: 'Invalid 2FA code' },
  MFA_TOKEN_INVALID: { ar: 'رمز MFA غير صالح أو منتهي الصلاحية', en: 'Invalid or expired MFA token' },
  ADMIN_EMAIL_TAKEN: { ar: 'البريد الإلكتروني مستخدم بالفعل', en: 'Email already taken' },
  CANNOT_MODIFY_SELF: { ar: 'لا يمكنك تعديل حسابك الخاص من هنا', en: 'Cannot modify your own account here' },
  LAST_OTP_CHANNEL: { ar: 'لا يمكن تعطيل آخر قناة OTP', en: 'Cannot disable the last OTP channel' },

  // Users
  USER_NOT_FOUND: { ar: 'المستخدم غير موجود', en: 'User not found' },
  ALREADY_BLOCKED: { ar: 'المستخدم محظور بالفعل', en: 'User already blocked' },
  NOT_BLOCKED: { ar: 'المستخدم غير محظور', en: 'User is not blocked' },
  CANNOT_BLOCK_SELF: { ar: 'لا يمكنك حظر نفسك', en: 'Cannot block yourself' },
  BUSINESS_SETUP_REQUIRED: { ar: 'يجب إنشاء ملف تجاري أولاً', en: 'Business setup required' },
  CAPABILITY_ALREADY_GRANTED: { ar: 'الصلاحية ممنوحة بالفعل', en: 'Capability already granted' },
  VERIFICATION_PENDING: { ar: 'طلب التحقق قيد المراجعة', en: 'Verification request is pending' },
  MEDIA_NOT_FOUND: { ar: 'الملف غير موجود', en: 'Media asset not found' },
  MEDIA_NOT_OWNED: { ar: 'لا تملك هذا الملف', en: 'Media asset not owned by you' },

  // Settings
  SETTING_NOT_FOUND: { ar: 'الإعداد غير موجود', en: 'Setting not found' },
  SETTING_INVALID_VALUE: { ar: 'قيمة الإعداد غير صالحة', en: 'Invalid setting value' },

  // Catalog
  CATEGORY_NOT_FOUND: { ar: 'الفئة غير موجودة', en: 'Category not found' },
  CATEGORY_POSTING_DISABLED: { ar: 'النشر في هذه الفئة غير مسموح', en: 'Posting in this category is disabled' },
  ATTRIBUTE_NOT_FOUND: { ar: 'الخاصية غير موجودة', en: 'Attribute not found' },
  ATTRIBUTE_IN_USE: { ar: 'الخاصية مستخدمة في إعلانات، أرشفها بدلاً من الحذف', en: 'Attribute is in use by listings, archive instead' },

  // Media
  FILE_TOO_LARGE: { ar: 'حجم الملف كبير جداً', en: 'File too large' },
  UNSUPPORTED_IMAGE_FORMAT: { ar: 'صيغة الصورة غير مدعومة', en: 'Unsupported image format' },
  UNSUPPORTED_VIDEO_FORMAT: { ar: 'صيغة الفيديو غير مدعومة', en: 'Unsupported video format' },
  UNSUPPORTED_DOCUMENT_FORMAT: { ar: 'صيغة المستند غير مدعومة', en: 'Unsupported document format' },
  VIDEO_DISABLED: { ar: 'رفع الفيديو غير متاح حالياً', en: 'Video upload is disabled' },
  VIDEO_TOO_LARGE: { ar: 'حجم الفيديو كبير جداً', en: 'Video file too large' },
  VIDEO_TOO_LONG: { ar: 'مدة الفيديو تتجاوز الحد المسموح', en: 'Video duration exceeds limit' },
  VIDEO_PROBE_FAILED: { ar: 'تعذر قراءة ملف الفيديو', en: 'Could not read video file' },
  MEDIA_IN_USE: { ar: 'الملف مرتبط بمحتوى ولا يمكن حذفه', en: 'Media is in use and cannot be deleted' },
  MEDIA_NOT_PRIVATE: { ar: 'الملف ليس خاصاً', en: 'Media is not private' },
  MEDIA_WRONG_KIND: { ar: 'نوع الملف غير مناسب', en: 'Wrong media kind' },
  IMAGE_REJECTED: { ar: 'الصورة غير مقبولة', en: 'Image rejected by classifier' },
  INVALID_PURPOSE: { ar: 'الغرض غير صالح', en: 'Invalid upload purpose' },
  NO_FILE: { ar: 'لم يتم إرفاق ملف', en: 'No file attached' },
  OTP_NOT_FOUND: { ar: 'لم يتم العثور على رمز التحقق', en: 'No OTP found' },

  // Listings
  LISTING_NOT_FOUND: { ar: 'الإعلان غير موجود', en: 'Listing not found' },
  LISTING_CAP_REACHED: { ar: 'وصلت إلى الحد الأقصى للإعلانات النشطة', en: 'Active listing cap reached' },
  LISTING_RATE_LIMIT: { ar: 'تجاوزت حد نشر الإعلانات، حاول لاحقاً', en: 'Listing rate limit exceeded' },
  LISTING_NOT_EDITABLE: { ar: 'لا يمكن تعديل هذا الإعلان', en: 'Listing cannot be edited' },
  LISTING_NOT_DRAFT: { ar: 'الإعلان ليس مسودة', en: 'Listing is not a draft' },
  LISTING_NOT_RENEWABLE: { ar: 'الإعلان غير قابل للتجديد الآن', en: 'Listing is not renewable now' },
  RENEW_WINDOW_EXPIRED: { ar: 'انتهت فترة التجديد المسموحة', en: 'Renewal window has expired' },
  CUSTOM_OTHER_TEXT_REQUIRED: { ar: 'يجب إدخال نص الفئة الأخرى', en: 'Custom other text is required' },
  INVALID_PRICE: { ar: 'السعر غير صالح', en: 'Invalid price' },
  INVALID_CURRENCY: { ar: 'العملة غير مدعومة', en: 'Unsupported currency' },
  CAPABILITY_REQUIRED: { ar: 'هذه الميزة تتطلب صلاحية خاصة', en: 'This feature requires a capability' },
  CONTACT_HIDDEN: { ar: 'طريقة التواصل هذه غير متاحة', en: 'This contact channel is hidden' },
  CONTACT_UNAVAILABLE: { ar: 'معلومات التواصل غير متوفرة', en: 'Contact info not available' },
  REVEAL_LIMIT: { ar: 'تجاوزت حد الكشف عن معلومات التواصل اليومي', en: 'Daily contact reveal limit reached' },

  // Slice 3 — Search / Favorites
  SAVED_SEARCH_NOT_FOUND: { ar: 'البحث المحفوظ غير موجود', en: 'Saved search not found' },
  SAVED_SEARCH_LIMIT: { ar: 'وصلت إلى الحد الأقصى للبحوث المحفوظة', en: 'Saved search limit reached' },
  SAVED_SEARCH_NAME_REQUIRED: { ar: 'اسم البحث مطلوب', en: 'Search name is required' },
  COMPARE_COUNT: { ar: 'يجب اختيار 2-4 إعلانات للمقارنة', en: 'Select 2-4 listings to compare' },
  COMPARE_MISMATCH: { ar: 'الإعلانات يجب أن تكون من نفس الفئة الجذرية', en: 'Listings must be from the same root category' },
  COMPARE_NOT_SUPPORTED: { ar: 'هذه الفئة لا تدعم المقارنة', en: 'This category does not support compare' },
  SORT_REQUIRES_LOCATION: { ar: 'الترتيب بالمسافة يتطلب إحداثيات', en: 'Distance sort requires coordinates' },

  // Slice 3 — Chat
  LISTING_UNAVAILABLE: { ar: 'الإعلان غير متاح', en: 'Listing is not available' },
  CANNOT_MESSAGE_SELF: { ar: 'لا يمكنك مراسلة نفسك', en: 'Cannot message yourself' },
  CHAT_DISABLED: { ar: 'المحادثة معطلة لهذا الإعلان', en: 'Chat is disabled for this listing' },
  CANNOT_MESSAGE_USER: { ar: 'لا يمكنك مراسلة هذا المستخدم', en: 'Cannot message this user' },
  MESSAGE_RATE_LIMIT: { ar: 'تجاوزت حد الرسائل، حاول لاحقاً', en: 'Message rate limit exceeded' },
  MESSAGE_BLOCKED: { ar: 'الرسالة تحتوي على محتوى محظور', en: 'Message contains blocked content' },
  OFFER_PENDING: { ar: 'يوجد عرض معلق بالفعل', en: 'An offer is already pending' },
  OFFER_NOT_PENDING: { ar: 'العرض ليس في حالة انتظار', en: 'Offer is not pending' },
  THREAD_NOT_FOUND: { ar: 'المحادثة غير موجودة', en: 'Thread not found' },
  MESSAGE_NOT_FOUND: { ar: 'الرسالة غير موجودة', en: 'Message not found' },
  OFFER_NOT_FOUND: { ar: 'العرض غير موجود', en: 'Offer not found' },
  QUICK_REPLY_NOT_FOUND: { ar: 'الرد السريع غير موجود', en: 'Quick reply not found' },
  QUICK_REPLY_LIMIT: { ar: 'وصلت إلى الحد الأقصى للردود السريعة', en: 'Quick reply limit reached' },
  OFFER_CURRENCY_MISMATCH: { ar: 'عملة العرض يجب أن تطابق عملة الإعلان', en: 'Offer currency must match listing currency' },
  MEDIA_ALREADY_ATTACHED: { ar: 'الملف مرتبط بالفعل', en: 'Media already attached' },

  // Slice 3 — Notifications
  NOTIFICATION_NOT_FOUND: { ar: 'الإشعار غير موجود', en: 'Notification not found' },

  // Slice 4 — Bookings / Rentals
  CANNOT_REQUEST_SELF: { ar: 'لا يمكنك طلب إعلانك الخاص', en: 'Cannot request your own listing' },
  CANNOT_REQUEST_USER: { ar: 'لا يمكنك التواصل مع هذا المستخدم', en: 'Cannot request from this user' },
  INVALID_DATES: { ar: 'التواريخ غير صالحة', en: 'Invalid dates' },
  WRONG_ACTOR: { ar: 'ليس لديك صلاحية هذا الإجراء', en: 'Wrong actor for this action' },
  INVALID_TRANSITION: { ar: 'الانتقال غير مسموح من الحالة الحالية', en: 'Invalid state transition' },
  NOT_ENDED_YET: { ar: 'لم تنته فترة الإيجار بعد', en: 'Rental period has not ended yet' },
  NOT_STARTED_YET: { ar: 'لم يبدأ الموعد بعد', en: 'Appointment has not started yet' },
  INVALID_SLOT: { ar: 'الموعد غير متاح', en: 'Invalid or unavailable slot' },
  SLOT_FULL: { ar: 'الموعد ممتلئ', en: 'Slot is full' },

  // Slice 4 — Jobs
  ALREADY_APPLIED: { ar: 'لقد تقدمت لهذه الوظيفة من قبل', en: 'Already applied to this job' },
  APPLICATION_LIMIT: { ar: 'تجاوزت حد التقديم اليومي', en: 'Daily application limit reached' },
  CV_REQUEST_OPEN: { ar: 'لديك طلب سيرة ذاتية مفتوح بالفعل', en: 'You already have an open CV request' },

  // Slice 4 — Business
  BUSINESS_EXISTS: { ar: 'لديك ملف تجاري بالفعل', en: 'Business profile already exists' },
  BUSINESS_REQUIRED: { ar: 'يجب إنشاء ملف تجاري أولاً', en: 'Business profile required' },
  INVALID_INVITE: { ar: 'رابط الدعوة غير صالح أو منتهي الصلاحية', en: 'Invalid or expired invite' },
  MEDIA_KIND_INVALID: { ar: 'نوع الملف غير مناسب لهذا الغرض', en: 'Media kind is invalid for this purpose' },

  // Slice 4 — Notification templates
  'notif.rental_request': { ar: 'طلب إيجار جديد', en: 'New rental request' },
  'notif.rental_request.body': { ar: 'طلب إيجار على "{title}"', en: 'Rental request on "{title}"' },
  'notif.rental_accepted': { ar: 'تم قبول طلب الإيجار', en: 'Rental request accepted' },
  'notif.rental_accepted.body': { ar: 'تم قبول طلبك لـ "{title}"', en: 'Your request for "{title}" was accepted' },
  'notif.rental_declined': { ar: 'تم رفض طلب الإيجار', en: 'Rental request declined' },
  'notif.rental_declined.body': { ar: 'تم رفض طلبك لـ "{title}"', en: 'Your request for "{title}" was declined' },
  'notif.rental_countered': { ar: 'عرض مضاد على الإيجار', en: 'Rental counter offer' },
  'notif.rental_countered.body': { ar: 'عرض مضاد على "{title}"', en: 'Counter offer on "{title}"' },
  'notif.rental_cancelled': { ar: 'تم إلغاء طلب الإيجار', en: 'Rental request cancelled' },
  'notif.rental_cancelled.body': { ar: 'تم إلغاء الإيجار لـ "{title}"', en: 'Rental for "{title}" was cancelled' },
  'notif.rental_completed': { ar: 'اكتمل الإيجار', en: 'Rental completed' },
  'notif.rental_completed.body': { ar: 'اكتمل إيجار "{title}"', en: 'Rental of "{title}" completed' },
  'notif.appointment_requested': { ar: 'موعد جديد', en: 'New appointment request' },
  'notif.appointment_requested.body': { ar: 'طلب موعد من {name}', en: 'Appointment request from {name}' },
  'notif.appointment_confirmed': { ar: 'تم تأكيد موعدك', en: 'Appointment confirmed' },
  'notif.appointment_confirmed.body': { ar: 'موعدك بتاريخ {date} مؤكد', en: 'Your appointment on {date} is confirmed' },
  'notif.appointment_declined': { ar: 'تم رفض الموعد', en: 'Appointment declined' },
  'notif.appointment_declined.body': { ar: 'تم رفض موعدك', en: 'Your appointment was declined' },
  'notif.appointment_reschedule': { ar: 'اقتراح تغيير موعد', en: 'Appointment reschedule proposed' },
  'notif.appointment_reschedule.body': { ar: 'اقتراح موعد جديد بتاريخ {date}', en: 'New time proposed: {date}' },
  'notif.appointment_cancelled': { ar: 'تم إلغاء الموعد', en: 'Appointment cancelled' },
  'notif.appointment_cancelled.body': { ar: 'تم إلغاء موعدك', en: 'Your appointment was cancelled' },
  'notif.appointment_completed': { ar: 'اكتمل الموعد', en: 'Appointment completed' },
  'notif.appointment_completed.body': { ar: 'اكتمل موعدك', en: 'Your appointment is complete' },
  'notif.appointment_no_show': { ar: 'لم يحضر العميل', en: 'Client no-show' },
  'notif.appointment_no_show.body': { ar: 'لم يحضر العميل للموعد', en: 'Client did not show up' },
  'notif.appointment_reminder_24h': { ar: 'تذكير: موعد غداً', en: 'Reminder: appointment tomorrow' },
  'notif.appointment_reminder_24h.body': { ar: 'موعدك غداً بتاريخ {date}', en: 'Your appointment is tomorrow: {date}' },
  'notif.appointment_reminder_2h': { ar: 'تذكير: موعد خلال ساعتين', en: 'Reminder: appointment in 2 hours' },
  'notif.appointment_reminder_2h.body': { ar: 'موعدك خلال ساعتين: {date}', en: 'Your appointment in 2 hours: {date}' },
  'notif.appointment_review_open': { ar: 'يمكنك الآن تقييم الخدمة', en: 'You can now review the service' },
  'notif.appointment_review_open.body': { ar: 'شاركنا تجربتك مع الخدمة', en: 'Share your experience with the service' },
  'notif.inquiry_received': { ar: 'استفسار جديد', en: 'New inquiry received' },
  'notif.inquiry_received.body': { ar: 'استفسار على "{title}"', en: 'Inquiry on "{title}"' },
  'notif.stay_confirmed': { ar: 'تم تأكيد الإقامة', en: 'Stay confirmed' },
  'notif.stay_confirmed.body': { ar: 'تم تأكيد إقامتك في "{title}"', en: 'Your stay at "{title}" is confirmed' },
  'notif.stay_disputed': { ar: 'تم الإبلاغ عن نزاع', en: 'Stay disputed' },
  'notif.stay_disputed.body': { ar: 'تم الإبلاغ عن نزاع على إقامتك', en: 'A dispute was raised on your stay' },
  'notif.job_application': { ar: 'طلب توظيف جديد', en: 'New job application' },
  'notif.job_application.body': { ar: 'تقدم {name} لوظيفة "{title}"', en: '{name} applied for "{title}"' },
  'notif.application_viewed': { ar: 'تم مشاهدة طلبك', en: 'Application viewed' },
  'notif.application_viewed.body': { ar: 'اطلع صاحب العمل على طلبك', en: 'The employer viewed your application' },
  'notif.application_status': { ar: 'تحديث حالة طلبك', en: 'Application status update' },
  'notif.application_status.body': { ar: 'حالة طلبك: {status}', en: 'Your application status: {status}' },
  'notif.application_withdrawn': { ar: 'تم سحب الطلب', en: 'Application withdrawn' },
  'notif.application_withdrawn.body': { ar: 'سحب المتقدم طلبه', en: 'The applicant withdrew their application' },
  'notif.cv_delivered': { ar: 'تم تسليم سيرتك الذاتية', en: 'CV delivered' },
  'notif.cv_delivered.body': { ar: 'سيرتك الذاتية جاهزة للمراجعة', en: 'Your CV is ready for review' },
  'notif.cv_revision_requested': { ar: 'طلب مراجعة السيرة الذاتية', en: 'CV revision requested' },
  'notif.cv_revision_requested.body': { ar: 'طلبت مراجعة سيرتك الذاتية', en: 'You requested a CV revision' },
  'notif.cv_approved': { ar: 'تمت الموافقة على السيرة الذاتية', en: 'CV approved' },
  'notif.cv_approved.body': { ar: 'وافقت على سيرتك الذاتية', en: 'You approved your CV' },
  'notif.business_invite': { ar: 'دعوة للانضمام إلى فريق', en: 'Business team invitation' },
  'notif.business_invite.body': { ar: 'دُعيت للانضمام إلى {name}', en: 'You were invited to join {name}' },
  'notif.business_staff_joined': { ar: 'انضم عضو جديد للفريق', en: 'New staff member joined' },
  'notif.business_staff_joined.body': { ar: 'انضم {email} إلى فريقك', en: '{email} joined your team' },

  // Notification templates (notif.<type>)
  'notif.new_message': { ar: 'رسالة جديدة من {senderName}', en: 'New message from {senderName}' },
  'notif.new_message.body': { ar: '{preview}', en: '{preview}' },
  'notif.new_offer': { ar: 'عرض سعر جديد', en: 'New price offer' },
  'notif.new_offer.body': { ar: 'عرض بـ {amount} {currency} على إعلانك', en: 'Offer of {amount} {currency} on your listing' },
  'notif.offer_accepted': { ar: 'تم قبول عرضك', en: 'Your offer was accepted' },
  'notif.offer_accepted.body': { ar: 'تم الاتفاق على {amount} {currency}', en: 'Agreed price: {amount} {currency}' },
  'notif.offer_rejected': { ar: 'تم رفض عرضك', en: 'Your offer was rejected' },
  'notif.offer_rejected.body': { ar: 'رفض البائع عرضك', en: 'The seller rejected your offer' },
  'notif.offer_countered': { ar: 'عرض مضاد', en: 'Counter offer received' },
  'notif.offer_countered.body': { ar: 'عرض مضاد بـ {amount} {currency}', en: 'Counter offer of {amount} {currency}' },
  'notif.listing_published': { ar: 'تم نشر إعلانك', en: 'Your listing is live' },
  'notif.listing_published.body': { ar: 'إعلانك "{title}" أصبح نشطاً', en: 'Your listing "{title}" is now active' },
  'notif.listing_expiring': { ar: 'إعلانك على وشك الانتهاء', en: 'Your listing is expiring soon' },
  'notif.listing_expiring.body': { ar: 'إعلان "{title}" ينتهي خلال {days} يوم', en: 'Listing "{title}" expires in {days} day(s)' },
  'notif.listing_status': { ar: 'تغيّر حالة إعلانك', en: 'Your listing status changed' },
  'notif.listing_status.body': { ar: 'إعلان "{title}": {reason}', en: 'Listing "{title}": {reason}' },
  'notif.saved_search_match': { ar: 'إعلان جديد يطابق بحثك', en: 'New listing matches your search' },
  'notif.saved_search_match.body': { ar: 'بحث "{name}": {title}', en: 'Search "{name}": {title}' },
  'notif.price_drop': { ar: 'انخفض سعر إعلان في مفضلتك', en: 'Price dropped on a favorited listing' },
  'notif.price_drop.body': { ar: '"{title}" الآن بـ {newPrice} {currency}', en: '"{title}" now {newPrice} {currency}' },
  'notif.listing_unavailable': { ar: 'إعلان في مفضلتك لم يعد متاحاً', en: 'A favorited listing is no longer available' },
  'notif.listing_unavailable.body': { ar: '"{title}" أصبح غير متاح', en: '"{title}" is no longer available' },

  // Slice 5 error codes
  CANNOT_REPORT_SELF: { ar: 'لا يمكنك الإبلاغ عن نفسك', en: 'Cannot report yourself' },
  ALREADY_REPORTED: { ar: 'لقد أبلغت عن هذا المحتوى من قبل', en: 'Already reported' },
  ALREADY_APPEALED: { ar: 'لقد قدمت طعناً من قبل', en: 'Already appealed' },
  NOT_QUALIFIED: { ar: 'غير مؤهل لكتابة تقييم', en: 'Not qualified to review' },
  ALREADY_REVIEWED: { ar: 'لقد قيّمت هذا المحتوى من قبل', en: 'Already reviewed' },
  ACCOUNT_BLOCKED: { ar: 'هذا الحساب محظور', en: 'Account is blocked' },
  MEDIA_BLOCKED: { ar: 'هذه الصورة محظورة', en: 'Media is blocked' },
  INVALID_STATE: { ar: 'الحالة الحالية لا تسمح بهذا الإجراء', en: 'Invalid state for this action' },
  REPLY_EXISTS: { ar: 'تم الرد على هذا التقييم من قبل', en: 'This review already has a reply' },
  STORAGE_QUOTA_EXCEEDED: { ar: 'تم استهلاك مساحة التخزين المخصصة لك', en: 'Storage quota exceeded' },
  CANNOT_SANCTION_SELF: { ar: 'لا يمكنك اتخاذ إجراء ضد نفسك', en: 'Cannot sanction yourself' },
  PLACE_IN_USE: { ar: 'المنطقة مستخدمة ولا يمكن حذفها', en: 'Place is in use and cannot be deleted' },
  EXPORT_RATE_LIMIT: { ar: 'يمكنك طلب تصدير البيانات مرة واحدة فقط في الساعة', en: 'Data export rate limit exceeded' },
  ENGINE_DISABLED: { ar: 'هذه الميزة غير متاحة حالياً', en: 'This engine is not enabled' },

  // Slice 5 notification templates
  'notif.report_received': { ar: 'تم استلام بلاغك', en: 'Report received' },
  'notif.report_received.body': { ar: 'شكراً، سنراجع البلاغ قريباً', en: 'Thank you, we will review your report soon' },
  'notif.account_restored': { ar: 'تم استعادة حسابك', en: 'Account restored' },
  'notif.account_restored.body': { ar: 'تم رفع الإيقاف عن حسابك', en: 'Your account suspension has been lifted' },
  'notif.verification_approved': { ar: 'تم قبول طلب التحقق', en: 'Verification approved' },
  'notif.verification_approved.body': { ar: 'تم التحقق من هويتك بنجاح', en: 'Your identity has been verified' },
  'notif.verification_rejected': { ar: 'تم رفض طلب التحقق', en: 'Verification rejected' },
  'notif.verification_rejected.body': { ar: 'تم رفض طلب التحقق: {reason}', en: 'Verification rejected: {reason}' },
  'notif.payment_approved': { ar: 'تم قبول الدفع', en: 'Payment approved' },
  'notif.payment_approved.body': { ar: 'تم قبول دفعتك لـ {purpose}', en: 'Your payment for {purpose} was approved' },
  'notif.payment_rejected': { ar: 'تم رفض الدفع', en: 'Payment rejected' },
  'notif.payment_rejected.body': { ar: 'تم رفض دفعتك: {reason}', en: 'Your payment was rejected: {reason}' },
  'notif.broadcast': { ar: 'رسالة من مربو', en: 'Message from MARBOU' },
  'notif.broadcast.body': { ar: 'لديك رسالة جديدة', en: 'You have a new message' },
  'notif.review_received': { ar: 'تقييم جديد', en: 'New review' },
  'notif.review_received.body': { ar: 'حصلت على تقييم {rating} نجوم', en: 'You received a {rating}-star review' },
  'notif.review_reply': { ar: 'رد على تقييمك', en: 'Reply to your review' },
  'notif.review_reply.body': { ar: 'رد صاحب الإعلان على تقييمك', en: 'The seller replied to your review' },
  'notif.appeal_decided': { ar: 'تم البت في طعنك', en: 'Appeal decided' },
  'notif.appeal_decided.body': { ar: 'قرار الطعن: {decision}', en: 'Appeal decision: {decision}' },
  'notif.support_reply': { ar: 'رد من الدعم', en: 'Support reply' },
  'notif.support_reply.body': { ar: 'قام فريق الدعم بالرد على تذكرتك', en: 'Our support team replied to your ticket' },

  // OTP email templates
  OTP_EMAIL_SUBJECT_REGISTER: { ar: 'رمز التحقق من مربو', en: 'Your MARBOU verification code' },
  OTP_EMAIL_SUBJECT_RESET: { ar: 'إعادة تعيين كلمة المرور - مربو', en: 'Reset your MARBOU password' },
  OTP_EMAIL_SUBJECT_CHANGE_EMAIL: { ar: 'تأكيد البريد الإلكتروني الجديد - مربو', en: 'Confirm your new email - MARBOU' },
  OTP_EMAIL_SUBJECT_DELETE_ACCOUNT: { ar: 'تأكيد حذف الحساب - مربو', en: 'Confirm account deletion - MARBOU' },
};

export function getMessage(code: string, lang: 'ar' | 'en'): string | undefined {
  return MESSAGES[code]?.[lang];
}

export function renderTemplate(template: string, vars: Record<string, string | number>): string {
  return template.replace(/\{(\w+)\}/g, (_, k) => String(vars[k] ?? ''));
}

export function getOtpEmailTemplate(
  purpose: string,
  code: string,
  lang: 'ar' | 'en',
): { subject: string; body: string } {
  const subjectKey = `OTP_EMAIL_SUBJECT_${purpose}`;
  const subject = getMessage(subjectKey, lang) ?? getMessage('OTP_EMAIL_SUBJECT_REGISTER', lang)!;

  const body =
    lang === 'ar'
      ? `رمز التحقق الخاص بك هو: <strong>${code}</strong>\nصالح لمدة 10 دقائق. لا تشاركه مع أحد.`
      : `Your verification code is: <strong>${code}</strong>\nValid for 10 minutes. Do not share it.`;

  return { subject, body };
}

export function getPasswordResetTemplate(
  code: string,
  lang: 'ar' | 'en',
): { subject: string; body: string } {
  const subject =
    lang === 'ar' ? 'إعادة تعيين كلمة المرور - مربو' : 'Reset your MARBOU password';
  const body =
    lang === 'ar'
      ? `رمز إعادة تعيين كلمة المرور: <strong>${code}</strong>\nصالح لمدة 10 دقائق.`
      : `Your password reset code: <strong>${code}</strong>\nValid for 10 minutes.`;
  return { subject, body };
}

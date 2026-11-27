require('dotenv').config();
const express = require('express');
const { Pool } = require('pg');
const cors = require('cors');
const path = require('path');

const app = express();
app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// الاتصال بقاعدة البيانات السحابية Neon
const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    ssl: { rejectUnauthorized: false }
});

// تهيئة بيانات تجريبية أولية للمعاينة (مستخدمين) إذا كانت فارغة
async function seedInitialData() {
    try {
        const usersCheck = await pool.query('SELECT COUNT(*) FROM users');
        if (parseInt(usersCheck.rows[0].count) === 0) {
            await pool.query(`
                INSERT INTO users (full_name, username, password_hash, role, branch_id) VALUES
                ('د. أحمد (الإدارة العامة)', 'admin', '1234', 'admin', NULL),
                ('د. كريم - فرع مول دار مصر', 'dr_darmasr', '1234', 'doctor', 1),
                ('د. سارة - فرع مول سايلو', 'dr_silo', '1234', 'doctor', 2),
                ('استقبال مول دار مصر', 'rec_darmasr', '1234', 'reception', 1),
                ('استقبال مول سايلو', 'rec_silo', '1234', 'reception', 2);
            `);
            console.log('✅ تم إضافة حسابات المستخدمين التجريبية بنجاح');
        }
    } catch (err) {
        console.error('خطأ في تهيئة البيانات:', err.message);
    }
}
seedInitialData();

// 1. تسجيل الدخول
app.post('/api/login', async (req, res) => {
    const { username, password } = req.body;
    try {
        const result = await pool.query(
            `SELECT u.id, u.full_name, u.username, u.role, u.branch_id, b.name as branch_name 
             FROM users u LEFT JOIN branches b ON u.branch_id = b.id 
             WHERE u.username = $1 AND u.password_hash = $2 AND u.is_active = TRUE`,
            [username, password]
        );
        if (result.rows.length === 0) {
            return res.status(401).json({ error: 'اسم المستخدم أو كلمة المرور غير صحيحة' });
        }
        res.json({ user: result.rows[0] });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// 2. جلب الفروع والأطباء
app.get('/api/meta', async (req, res) => {
    try {
        const branches = await pool.query('SELECT * FROM branches ORDER BY id');
        const doctors = await pool.query("SELECT id, full_name, branch_id FROM users WHERE role IN ('doctor', 'admin')");
        res.json({ branches: branches.rows, doctors: doctors.rows });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// 3. إدارة المرضى (إضافة وبحث موحد بين الفرعين)
app.get('/api/patients', async (req, res) => {
    try {
        const result = await pool.query('SELECT * FROM patients ORDER BY id DESC');
        res.json(result.rows);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/patients', async (req, res) => {
    const { full_name, phone, age, gender, medical_history } = req.body;
    const file_number = 'DH-' + Math.floor(1000 + Math.random() * 9000);
    try {
        const result = await pool.query(
            `INSERT INTO patients (file_number, full_name, phone, age, gender, medical_history) 
             VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
            [file_number, full_name, phone, age || null, gender, medical_history]
        );
        res.json(result.rows[0]);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// 4. المواعيد وقائمة الانتظار لكل فرع
app.get('/api/appointments', async (req, res) => {
    const { branch_id } = req.query;
    try {
        let query = `
            SELECT a.*, p.full_name as patient_name, p.phone, p.file_number, b.name as branch_name, u.full_name as doctor_name
            FROM appointments a
            JOIN patients p ON a.patient_id = p.id
            JOIN branches b ON a.branch_id = b.id
            LEFT JOIN users u ON a.doctor_id = u.id
        `;
        const params = [];
        if (branch_id && branch_id !== 'all') {
            query += ' WHERE a.branch_id = $1';
            params.push(branch_id);
        }
        query += ' ORDER BY a.id DESC';
        const result = await pool.query(query, params);
        res.json(result.rows);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/appointments', async (req, res) => {
    const { patient_id, branch_id, doctor_id, visit_type, notes } = req.body;
    try {
        const result = await pool.query(
            `INSERT INTO appointments (patient_id, branch_id, doctor_id, visit_type, notes) 
             VALUES ($1, $2, $3, $4, $5) RETURNING *`,
            [patient_id, branch_id, doctor_id || null, visit_type, notes]
        );
        res.json(result.rows[0]);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.patch('/api/appointments/:id/status', async (req, res) => {
    const { status } = req.body;
    try {
        await pool.query('UPDATE appointments SET status = $1 WHERE id = $2', [status, req.params.id]);
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// 5. خريطة الأسنان وخطط العلاج (Dental Chart & Treatments)
app.get('/api/treatments/:patient_id', async (req, res) => {
    try {
        const result = await pool.query(
            `SELECT t.*, b.name as branch_name FROM dental_treatments t 
             LEFT JOIN branches b ON t.branch_id = b.id 
             WHERE t.patient_id = $1 ORDER BY t.id DESC`,
            [req.params.patient_id]
        );
        res.json(result.rows);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/treatments', async (req, res) => {
    const { patient_id, branch_id, doctor_id, tooth_number, procedure_name, total_cost, paid_amount } = req.body;
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const trResult = await client.query(
            `INSERT INTO dental_treatments (patient_id, branch_id, doctor_id, tooth_number, procedure_name, total_cost, paid_amount, status) 
             VALUES ($1, $2, $3, $4, $5, $6, $7, 'in_progress') RETURNING *`,
            [patient_id, branch_id, doctor_id || null, tooth_number, procedure_name, total_cost, paid_amount || 0]
        );
        if (parseFloat(paid_amount) > 0) {
            await client.query(
                `INSERT INTO transactions (branch_id, patient_id, treatment_id, type, category, amount, payment_method) 
                 VALUES ($1, $2, $3, 'income', $4, $5, 'cash')`,
                [branch_id, patient_id, trResult.rows[0].id, `علاج أسنان (سن ${tooth_number} - ${procedure_name})`, paid_amount]
            );
        }
        await client.query('COMMIT');
        res.json(trResult.rows[0]);
    } catch (err) {
        await client.query('ROLLBACK');
        res.status(500).json({ error: err.message });
    } finally {
        client.release();
    }
});

// سداد دفعة إضافية على خطة علاج
app.post('/api/treatments/:id/pay', async (req, res) => {
    const { amount, branch_id, payment_method } = req.body;
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const tr = await client.query(
            'UPDATE dental_treatments SET paid_amount = paid_amount + $1 WHERE id = $2 RETURNING *',
            [amount, req.params.id]
        );
        const treatment = tr.rows[0];
        await client.query(
            `INSERT INTO transactions (branch_id, patient_id, treatment_id, type, category, amount, payment_method) 
             VALUES ($1, $2, $3, 'income', $4, $5, $6)`,
            [branch_id || treatment.branch_id, treatment.patient_id, treatment.id, `دفعة علاج (سن ${treatment.tooth_number})`, amount, payment_method || 'cash']
        );
        await client.query('COMMIT');
        res.json(treatment);
    } catch (err) {
        await client.query('ROLLBACK');
        res.status(500).json({ error: err.message });
    } finally {
        client.release();
    }
});

// 6. معامل التركيبات (Lab Orders)
app.get('/api/lab-orders', async (req, res) => {
    const { branch_id } = req.query;
    try {
        let query = `
            SELECT l.*, p.full_name as patient_name, b.name as branch_name 
            FROM lab_orders l 
            JOIN patients p ON l.patient_id = p.id 
            JOIN branches b ON l.branch_id = b.id
        `;
        const params = [];
        if (branch_id && branch_id !== 'all') {
            query += ' WHERE l.branch_id = $1';
            params.push(branch_id);
        }
        query += ' ORDER BY l.id DESC';
        const result = await pool.query(query, params);
        res.json(result.rows);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/lab-orders', async (req, res) => {
    const { patient_id, branch_id, lab_name, work_type, tooth_shade, due_date, lab_cost, notes } = req.body;
    try {
        const result = await pool.query(
            `INSERT INTO lab_orders (patient_id, branch_id, lab_name, work_type, tooth_shade, due_date, lab_cost, notes) 
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING *`,
            [patient_id, branch_id, lab_name, work_type, tooth_shade, due_date || null, lab_cost || 0, notes]
        );
        res.json(result.rows[0]);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.patch('/api/lab-orders/:id/status', async (req, res) => {
    const { status } = req.body;
    try {
        await pool.query('UPDATE lab_orders SET status = $1 WHERE id = $2', [status, req.params.id]);
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// 7. الخزينة والحسابات (لكل فرع ومجمعة)
app.get('/api/finance', async (req, res) => {
    const { branch_id } = req.query;
    try {
        let query = `
            SELECT tr.*, b.name as branch_name, p.full_name as patient_name 
            FROM transactions tr 
            LEFT JOIN branches b ON tr.branch_id = b.id 
            LEFT JOIN patients p ON tr.patient_id = p.id
        `;
        const params = [];
        if (branch_id && branch_id !== 'all') {
            query += ' WHERE tr.branch_id = $1';
            params.push(branch_id);
        }
        query += ' ORDER BY tr.id DESC LIMIT 100';
        const result = await pool.query(query, params);
        res.json(result.rows);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/finance/expense', async (req, res) => {
    const { branch_id, category, amount, payment_method } = req.body;
    try {
        const result = await pool.query(
            `INSERT INTO transactions (branch_id, type, category, amount, payment_method) 
             VALUES ($1, 'expense', $2, $3, $4) RETURNING *`,
            [branch_id, category, amount, payment_method || 'cash']
        );
        res.json(result.rows[0]);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// 8. إدارة المستخدمين (12 مستخدم)
app.get('/api/users', async (req, res) => {
    try {
        const result = await pool.query(
            `SELECT u.id, u.full_name, u.username, u.role, u.branch_id, b.name as branch_name 
             FROM users u LEFT JOIN branches b ON u.branch_id = b.id ORDER BY u.id`
        );
        res.json(result.rows);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/users', async (req, res) => {
    const { full_name, username, password, role, branch_id } = req.body;
    try {
        const result = await pool.query(
            `INSERT INTO users (full_name, username, password_hash, role, branch_id) 
             VALUES ($1, $2, $3, $4, $5) RETURNING id, full_name, username, role, branch_id`,
            [full_name, username, password, role, branch_id || null]
        );
        res.json(result.rows[0]);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`🚀 سيرفر مراكز دهب للأسنان يعمل على المنفذ ${PORT}`));
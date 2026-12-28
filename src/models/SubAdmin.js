import { DataTypes, Model } from "sequelize";
import bcrypt from "bcrypt";
import { sequelize } from "../lib/db.js";
import { generateShortCode } from "../lib/shortCode.js";

export class SubAdmin extends Model {
  async comparePassword(password) {
    return bcrypt.compare(password, this.password);
  }

  toJSON() {
    const values = { ...this.get() };
    values._id = values.id;
    delete values.password;
    delete values.waiterPassword;
    delete values.waiterPin;
    delete values.resetPasswordOtp;
    delete values.resetPasswordOtpExpires;
    if (Array.isArray(values.waiters)) {
      values.waiters = values.waiters
        .filter((w) => w && w.name)
        .map(({ name }) => ({ name }));
    }
    return values;
  }
}

SubAdmin.init(
  {
    id: {
      type: DataTypes.UUID,
      defaultValue: DataTypes.UUIDV4,
      primaryKey: true,
    },
    _id: {
      type: DataTypes.VIRTUAL,
      get() {
        return this.id;
      }
    },
    name: {
      type: DataTypes.STRING,
      allowNull: false,
    },
    logo: {
      type: DataTypes.TEXT,
      defaultValue: "",
    },
    email: {
      type: DataTypes.STRING,
      allowNull: false,
      unique: true,
      validate: {
        isEmail: true,
      },
    },
    phone: {
      type: DataTypes.STRING,
      defaultValue: "",
    },
    password: {
      type: DataTypes.STRING,
      allowNull: false,
    },
    status: {
      type: DataTypes.STRING,
      defaultValue: "active",
    },
    role: {
      type: DataTypes.STRING,
      defaultValue: "subadmin",
    },
    whatsAppConnected: {
      type: DataTypes.BOOLEAN,
      defaultValue: false,
    },
    whatsAppNumber: {
      type: DataTypes.STRING,
      defaultValue: "",
    },
    address: {
      type: DataTypes.STRING,
      defaultValue: "",
    },
    deliveryRadius: {
      type: DataTypes.FLOAT,
      defaultValue: 0,
    },
    lat: {
      type: DataTypes.FLOAT,
      defaultValue: 0,
    },
    lng: {
      type: DataTypes.FLOAT,
      defaultValue: 0,
    },
    themeColor: {
      type: DataTypes.STRING,
      defaultValue: "#1d6f56",
    },
    publicMenuTheme: {
      type: DataTypes.ENUM('default', 'lapinoz', 'modern', 'dark', 'list', 'elegant', 'custom', 'food-app'),
      defaultValue: "default",
    },
    waiterTone: {
      type: DataTypes.TEXT,
      defaultValue: "default",
    },
    orderTone: {
      type: DataTypes.TEXT,
      defaultValue: "default",
    },
    waiterPin: {
      type: DataTypes.STRING,
      defaultValue: "",
    },
    waiterName: {
      type: DataTypes.STRING,
      defaultValue: "",
    },
    // Stored as a bcrypt hash. It is never returned by an API response.
    waiterPassword: {
      type: DataTypes.STRING,
      defaultValue: "",
    },
    // Each entry stores { name, password }, where password is a bcrypt hash.
    // The API never returns this column to a public client.
    waiters: {
      type: DataTypes.JSONB,
      defaultValue: [],
    },
    enableDineIn: {
      type: DataTypes.BOOLEAN,
      defaultValue: true,
    },
    enableTakeAway: {
      type: DataTypes.BOOLEAN,
      defaultValue: true,
    },
    enableDelivery: {
      type: DataTypes.BOOLEAN,
      defaultValue: true,
    },
    enableCOD: {
      type: DataTypes.BOOLEAN,
      defaultValue: true,
    },
    autoAcceptOrders: {
      type: DataTypes.BOOLEAN,
      defaultValue: true,
    },
    resetPasswordOtp: {
      type: DataTypes.STRING,
      allowNull: true,
    },
    resetPasswordOtpExpires: {
      type: DataTypes.DATE,
      allowNull: true,
    },
    sgstPercent: {
      type: DataTypes.FLOAT,
      defaultValue: 0,
    },
    cgstPercent: {
      type: DataTypes.FLOAT,
      defaultValue: 0,
    },
    deliveryCharges: {
      type: DataTypes.FLOAT,
      defaultValue: 0,
    },
    subscriptionPlanId: {
      type: DataTypes.UUID,
      allowNull: true,
    },
    subscriptionStatus: {
      type: DataTypes.STRING,
      defaultValue: "active",
    },
    shortCode: {
      type: DataTypes.STRING(16),
      allowNull: true,
      unique: true,
    },
  },
  {
    sequelize,
    modelName: "SubAdmin",
    hooks: {
      beforeValidate: (subadmin) => {
        if (!subadmin.shortCode) {
          subadmin.shortCode = generateShortCode(6);
        }
      },
      beforeSave: async (subadmin) => {
        if (subadmin.changed("password")) {
          subadmin.password = await bcrypt.hash(subadmin.password, 10);
        }
        if (subadmin.changed("waiterPassword") && subadmin.waiterPassword) {
          subadmin.waiterPassword = await bcrypt.hash(subadmin.waiterPassword, 10);
        }
      },
    },
  }
);

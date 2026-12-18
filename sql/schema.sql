-- ECI DRIVE : reservation de creneaux vehicule
-- Deux protections contre la double reservation :
--   1. verrou ligne sur le creneau (SELECT ... FOR UPDATE) dans le service
--   2. contrainte UNIQUE en base : au plus une reservation active par creneau,
--      meme si un bug applicatif contourne le verrou.

CREATE DATABASE IF NOT EXISTS eci_drive CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
USE eci_drive;

DROP TABLE IF EXISTS payment_events;
DROP TABLE IF EXISTS bookings;
DROP TABLE IF EXISTS slots;
DROP TABLE IF EXISTS vehicles;

CREATE TABLE vehicles (
  id         INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  name       VARCHAR(100) NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)
) ENGINE=InnoDB;

CREATE TABLE slots (
  id         INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  vehicle_id INT UNSIGNED NOT NULL,
  starts_at  DATETIME NOT NULL,
  ends_at    DATETIME NOT NULL,
  price_cents INT UNSIGNED NOT NULL,
  CONSTRAINT fk_slot_vehicle FOREIGN KEY (vehicle_id) REFERENCES vehicles(id),
  CONSTRAINT chk_slot_range CHECK (ends_at > starts_at),
  UNIQUE KEY uq_vehicle_start (vehicle_id, starts_at)
) ENGINE=InnoDB;

CREATE TABLE bookings (
  id              INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  slot_id         INT UNSIGNED NOT NULL,
  customer_email  VARCHAR(255) NOT NULL,
  status          ENUM('pending_payment','confirmed','cancelled') NOT NULL DEFAULT 'pending_payment',
  idempotency_key VARCHAR(64) NOT NULL,
  hold_expires_at DATETIME(3) NOT NULL,
  created_at      DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at      DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),

  -- MySQL n'a pas d'index unique partiel : on passe par une colonne generee
  -- qui vaut slot_id tant que la reservation est active, NULL sinon.
  -- UNIQUE ignore les NULL, donc les reservations annulees ne bloquent rien.
  active_slot_id  INT UNSIGNED GENERATED ALWAYS AS (IF(status <> 'cancelled', slot_id, NULL)) STORED,

  CONSTRAINT fk_booking_slot FOREIGN KEY (slot_id) REFERENCES slots(id),
  UNIQUE KEY uq_one_active_booking_per_slot (active_slot_id),
  UNIQUE KEY uq_idempotency_key (idempotency_key),
  KEY idx_slot_status (slot_id, status)
) ENGINE=InnoDB;

-- Journal des notifications de paiement : la cle primaire sur event_id
-- rend le traitement idempotent (le PSP renvoie souvent la meme notif).
CREATE TABLE payment_events (
  event_id     VARCHAR(100) PRIMARY KEY,
  booking_id   INT UNSIGNED NOT NULL,
  type         ENUM('payment.succeeded','payment.refunded') NOT NULL,
  amount_cents INT UNSIGNED NOT NULL,
  outcome      VARCHAR(40) NOT NULL,
  received_at  DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  CONSTRAINT fk_event_booking FOREIGN KEY (booking_id) REFERENCES bookings(id)
) ENGINE=InnoDB;

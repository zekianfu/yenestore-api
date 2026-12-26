CREATE TABLE "requests" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "requests_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"shop_id" integer NOT NULL,
	"product_id" integer NOT NULL,
	"buyer_user_id" bigint NOT NULL,
	"product_name" varchar(120) NOT NULL,
	"price_santim" bigint NOT NULL,
	"price_unit" varchar(8) NOT NULL,
	"message" varchar(500),
	"from_date" date,
	"to_date" date,
	"visit_date" date,
	"days" smallint,
	"total_santim" bigint,
	"status" varchar(8) DEFAULT 'new' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"handled_at" timestamp with time zone,
	"handled_by" bigint,
	CONSTRAINT "requests_status" CHECK (status in ('new', 'handled')),
	CONSTRAINT "requests_range" CHECK (to_date is null or (from_date is not null and to_date >= from_date))
);
--> statement-breakpoint
CREATE TABLE "shop_kinds" (
	"key" varchar(24) PRIMARY KEY NOT NULL,
	"name_en" varchar(40) NOT NULL,
	"name_am" varchar(40) NOT NULL,
	"note_en" varchar(80) DEFAULT '' NOT NULL,
	"note_am" varchar(80) DEFAULT '' NOT NULL,
	"icon" varchar(16) DEFAULT 'box' NOT NULL,
	"colour" varchar(7) DEFAULT '#8E8E93' NOT NULL,
	"mode" varchar(8) DEFAULT 'order' NOT NULL,
	"units" jsonb DEFAULT '["item"]'::jsonb NOT NULL,
	"dates" varchar(8) DEFAULT 'none' NOT NULL,
	"fields" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"options" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"suggestions" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"built_in" boolean DEFAULT false NOT NULL,
	"signup" boolean DEFAULT true NOT NULL,
	"sort" smallint DEFAULT 100 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" bigint,
	CONSTRAINT "shop_kinds_mode" CHECK (mode in ('order', 'ask')),
	CONSTRAINT "shop_kinds_dates" CHECK (dates in ('none', 'range', 'day')),
	CONSTRAINT "shop_kinds_ask_only_dates" CHECK (mode = 'ask' or dates = 'none')
);
--> statement-breakpoint
-- The built-in kinds: the three every shop used so far, and cars, car rental and houses (kinds.png).
INSERT INTO "shop_kinds" ("key", "name_en", "name_am", "note_en", "note_am", "icon", "colour", "mode", "units", "dates", "fields", "options", "suggestions", "built_in", "signup", "sort") VALUES
('phones', 'Phones', 'ስልኮች', 'Phones, tablets, accessories', 'ስልኮች፣ ታብሌቶች፣ ተጨማሪ ዕቃዎች', 'device', '#2A78C0', 'order', '["item"]'::jsonb, 'none', '[{"key": "brand", "label": "Brand", "labelAm": "ብራንድ"}, {"key": "model", "label": "Model", "labelAm": "ሞዴል"}, {"key": "condition", "label": "Condition", "labelAm": "ሁኔታ", "choices": ["New, sealed", "Used, like new", "Used, good", "Refurbished"]}, {"key": "sim", "label": "SIM", "labelAm": "ሲም", "choices": ["Single SIM", "Dual SIM", "eSIM", "Dual SIM + eSIM"]}, {"key": "battery", "label": "Battery", "labelAm": "ባትሪ"}, {"key": "warranty", "label": "Warranty", "labelAm": "ዋስትና"}]'::jsonb, '["Storage", "Colour"]'::jsonb, '{"Storage": ["64 GB", "128 GB", "256 GB", "512 GB", "1 TB"], "Colour": ["Black", "White", "Blue", "Red", "Green", "Purple", "Gold", "Silver", "Pink", "Grey"]}'::jsonb, true, true, 10),
('clothes', 'Clothes', 'ልብሶች', 'Clothes, shoes, bags', 'ልብሶች፣ ጫማዎች፣ ቦርሳዎች', 'shirt', '#FF2D55', 'order', '["item"]'::jsonb, 'none', '[{"key": "brand", "label": "Brand", "labelAm": "ብራንድ"}, {"key": "material", "label": "Material", "labelAm": "ጨርቅ"}, {"key": "fit", "label": "Fit", "labelAm": "ልክ", "choices": ["Slim", "Regular", "Loose", "Oversized"]}, {"key": "for", "label": "For", "labelAm": "ለማን", "choices": ["Men", "Women", "Kids", "Unisex"]}, {"key": "care", "label": "Care", "labelAm": "እንክብካቤ"}, {"key": "sizeGuide", "label": "Size guide", "labelAm": "የመጠን መመሪያ"}]'::jsonb, '["Size", "Colour"]'::jsonb, '{"Size": ["XS", "S", "M", "L", "XL", "XXL", "36", "37", "38", "39", "40", "41", "42", "43", "44", "45", "46"], "Colour": ["Black", "White", "Blue", "Red", "Green", "Purple", "Gold", "Silver", "Pink", "Grey"]}'::jsonb, true, true, 20),
('general', 'General', 'ጠቅላላ', 'Anything else', 'ሌላ ማንኛውም', 'box', '#8E8E93', 'order', '["item"]'::jsonb, 'none', '[{"key": "brand", "label": "Brand", "labelAm": "ብራንድ"}]'::jsonb, '[]'::jsonb, '{}'::jsonb, true, true, 30),
('cars', 'Cars for sale', 'የሚሸጡ መኪናዎች', 'Buyers call or ask; no cart', 'ገዢዎች ይደውላሉ ወይም ይጠይቃሉ', 'car', '#34C759', 'ask', '["item"]'::jsonb, 'none', '[{"key": "make", "label": "Make", "labelAm": "ስሪት"}, {"key": "model", "label": "Model", "labelAm": "ሞዴል"}, {"key": "year", "label": "Year", "labelAm": "ዓመት"}, {"key": "km", "label": "Kilometres", "labelAm": "ኪሎ ሜትር"}, {"key": "gearbox", "label": "Gearbox", "labelAm": "ማርሽ", "choices": ["Automatic", "Manual"]}, {"key": "fuel", "label": "Fuel", "labelAm": "ነዳጅ", "choices": ["Petrol", "Diesel", "Electric", "Hybrid"]}, {"key": "condition", "label": "Condition", "labelAm": "ሁኔታ", "choices": ["New", "Used, good", "Used, fair"]}, {"key": "plate", "label": "Plate", "labelAm": "ሰሌዳ"}]'::jsonb, '[]'::jsonb, '{}'::jsonb, true, true, 40),
('car_rental', 'Car rental', 'የመኪና ኪራይ', 'Priced per day; buyers ask for dates', 'በቀን ዋጋ፤ ገዢዎች ቀን ይጠይቃሉ', 'key', '#5856D6', 'ask', '["day"]'::jsonb, 'range', '[{"key": "make", "label": "Make", "labelAm": "ስሪት"}, {"key": "model", "label": "Model", "labelAm": "ሞዴል"}, {"key": "year", "label": "Year", "labelAm": "ዓመት"}, {"key": "gearbox", "label": "Gearbox", "labelAm": "ማርሽ", "choices": ["Automatic", "Manual"]}, {"key": "seats", "label": "Seats", "labelAm": "መቀመጫ"}, {"key": "driver", "label": "Driver", "labelAm": "ሹፌር", "choices": ["With driver", "Without driver", "Either"]}]'::jsonb, '[]'::jsonb, '{}'::jsonb, true, true, 50),
('houses', 'Houses & property', 'ቤትና ንብረት', 'For sale or rent; buyers book a visit', 'ለሽያጭ ወይም ለኪራይ፤ ገዢዎች ለመጎብኘት ቀን ይይዛሉ', 'home', '#A5482E', 'ask', '["item", "month"]'::jsonb, 'day', '[{"key": "for", "label": "For", "labelAm": "ለ", "choices": ["Sale", "Rent"]}, {"key": "bedrooms", "label": "Bedrooms", "labelAm": "መኝታ ክፍሎች"}, {"key": "bathrooms", "label": "Bathrooms", "labelAm": "መታጠቢያ ቤቶች"}, {"key": "area", "label": "Area (m²)", "labelAm": "ስፋት (ሜ²)"}, {"key": "furnished", "label": "Furnished", "labelAm": "የቤት ዕቃ ያለው", "choices": ["Yes", "No"]}, {"key": "place", "label": "Area of town", "labelAm": "ሰፈር"}]'::jsonb, '[]'::jsonb, '{}'::jsonb, true, true, 60);
--> statement-breakpoint
ALTER TABLE "applications" ALTER COLUMN "shop_type" SET DATA TYPE varchar(24) USING "shop_type"::text;--> statement-breakpoint
ALTER TABLE "item_alerts" ALTER COLUMN "shop_type" SET DATA TYPE varchar(24) USING "shop_type"::text;--> statement-breakpoint
ALTER TABLE "shops" ALTER COLUMN "type" SET DATA TYPE varchar(24) USING "type"::text;--> statement-breakpoint
ALTER TABLE "products" ADD COLUMN "price_unit" varchar(8) DEFAULT 'item' NOT NULL;--> statement-breakpoint
ALTER TABLE "requests" ADD CONSTRAINT "requests_shop_id_shops_id_fk" FOREIGN KEY ("shop_id") REFERENCES "public"."shops"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "requests" ADD CONSTRAINT "requests_buyer_user_id_users_id_fk" FOREIGN KEY ("buyer_user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "requests" ADD CONSTRAINT "requests_product_fk" FOREIGN KEY ("shop_id","product_id") REFERENCES "public"."products"("shop_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "requests_shop_idx" ON "requests" USING btree ("shop_id","status","created_at");--> statement-breakpoint
CREATE INDEX "requests_buyer_idx" ON "requests" USING btree ("buyer_user_id","created_at");--> statement-breakpoint
ALTER TABLE "applications" ADD CONSTRAINT "applications_shop_type_shop_kinds_key_fk" FOREIGN KEY ("shop_type") REFERENCES "public"."shop_kinds"("key") ON DELETE no action ON UPDATE cascade;--> statement-breakpoint
ALTER TABLE "shops" ADD CONSTRAINT "shops_type_shop_kinds_key_fk" FOREIGN KEY ("type") REFERENCES "public"."shop_kinds"("key") ON DELETE no action ON UPDATE cascade;--> statement-breakpoint
DROP TYPE "public"."shop_type";